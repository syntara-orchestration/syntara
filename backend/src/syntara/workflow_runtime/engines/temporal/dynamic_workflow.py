"""V2 workflow execution engine with concurrent execution and convergence support.

Parallelism is implicit - when multiple edges originate from the same port (or node),
downstream nodes execute concurrently. No dedicated parallel node type is needed.
"""

import asyncio
import collections
import copy
import json
from datetime import timedelta
from typing import Any, ClassVar, cast
from uuid import UUID, uuid5

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError, ChildWorkflowError, TerminatedError
from temporalio.exceptions import CancelledError as TemporalCancelledError
from temporalio.exceptions import TimeoutError as TemporalTimeoutError
from temporalio.workflow import ParentClosePolicy

# Everything this package contributes to the workflow is passed through. The
# sandbox reloads any module that is not, on every run and every replay, and
# the reloaded copies are never freed: jsonschema, attrs and referencing come
# in through the node models and the expression evaluator, so a worker that
# replays completed executions to answer queries leaked about 2 MB per replay.
with workflow.unsafe.imports_passed_through():
    from pydantic import ValidationError

    from syntara.core.exceptions import SafeValueError
    from syntara.execution_plane.utils import execution_plane_supported_node_types
    from syntara.workflow_core.graph import ActivityNode, WorkflowGraph
    from syntara.workflow_core.models import (
        BRANCH_SKIPPING_NODE_TYPES,
        NODE_OUTPUT_MODELS,
        PORT_ROUTED_NODE_TYPES,
        ActivityName,
        ConvergeStrategy,
        DoWhileLoopState,
        ForEachLoopState,
        LoopState,
        LoopType,
        NodeType,
    )
    from syntara.workflow_core.output_mapping import DeclaredOutputContractError, apply_declared_output_mapping
    from syntara.workflow_core.utils.credential_scrubber import (
        scrub_credential_values,
        scrub_credentials,
    )
    from syntara.workflow_core.utils.namespace_resolver import NamespaceResolver
    from syntara.workflow_runtime.engines.temporal.activities.credential_resolution_activity import (
        resolve_workflow_credentials,
    )
    from syntara.workflow_runtime.engines.temporal.activities.ep.ep_cancellation_activity import (
        cancel_execution_plane_work_activity,
    )
    from syntara.workflow_runtime.engines.temporal.activities.integration_resolution_activity import (
        resolve_workflow_integration,
    )
    from syntara.workflow_runtime.engines.temporal.activities.integration_scope_activity import validate_node_references
    from syntara.workflow_runtime.engines.temporal.activities.wait_activity import complete_wait
    from syntara.workflow_runtime.engines.temporal.approval_mixin import WorkflowApprovalMixin
    from syntara.workflow_runtime.engines.temporal.constants import (
        DEFAULT_ACTIVITY_TIMEOUT_SECONDS,
        ENGINE_MAX_OUTPUT_BYTES_KEY,
        ENGINE_TIMEOUT_SECONDS_KEY,
        INTERNAL_ACTIVITY_HEARTBEAT_TIMEOUT_SECONDS,
        SANITIZED_INPUT_MAPPING_KEY,
        is_converge_timeout_reason,
    )
    from syntara.workflow_runtime.engines.temporal.converge_mixin import WorkflowConvergeMixin
    from syntara.workflow_runtime.engines.temporal.form_prompt_mixin import WorkflowFormPromptMixin
    from syntara.workflow_runtime.engines.temporal.node_settings_resolver import (
        resolve_continue_on_failure,
        resolve_decision_window,
        resolve_form_prompt_response_window,
        resolve_max_iterations,
        resolve_max_output_bytes,
        resolve_retry_policy,
        resolve_timeout,
    )
    from syntara.workflow_runtime.engines.temporal.retry_mixin import WorkflowRetryMixin
    from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import (
        join_loop_iteration_id,
        loop_body_temporal_activity_id,
        loop_control_activity_id,
        loop_index_chain,
        retry_loop_record_node_id,
        strip_loop_iteration_suffixes,
    )
    from syntara.workflow_runtime.engines.unified_eval import safe_eval_with_namespace
    from syntara.workflow_runtime.engines.utils.timeout_messages import build_timeout_error_message
    from syntara.workflows.models.activity_execution import ActivityStatus
    from syntara.workflows.models.workflow_definition import WorkflowDefinition
    from syntara.workflows.utils.loop_iteration_names import strip_iteration_suffix

_SUBWORKFLOW_ITERATION_IDS_PATCH = "subworkflow-iteration-unique-ids"
_SUBWORKFLOW_COMPLETED_WITH_ERRORS_PATCH = "subworkflow-completed-with-errors-success"
_PENDING_NODE_CANCELLATION_PATCH = "workflow-cancel-pending-node-tasks"
_SUBWORKFLOW_EXECUTION_TIMEOUT_PATCH = "subworkflow-node-execution-timeout"
_SUBWORKFLOW_EXECUTION_TIMEOUT_REMOVED_PATCH = "subworkflow-node-execution-timeout-removed"
_SUBWORKFLOW_SANITIZED_IO_PATCH = "subworkflow-sanitized-io"
_DETACHED_NODES_RESULT_PATCH = "workflow-result-detached-nodes"

# Trigger types allowed for dynamic dispatch via Temporal activities.
# Each entry must have a corresponding @activity.defn with a matching name.
ALLOWED_TRIGGER_TYPES: set[str] = {
    ActivityName.EDA_TRIGGER,
    ActivityName.FORM_TRIGGER,
    ActivityName.MANUAL_TRIGGER,
    ActivityName.SCHEDULED_TRIGGER,
    ActivityName.SUBWORKFLOW_TRIGGER,
    ActivityName.WEBHOOK_TRIGGER,
}

# Marker value for pre-resolved node inputs in test executions
PRE_RESOLVED_MARKER = "__pre_resolved"

# Snapshot process-wide configuration at worker import time. Calling
# get_settings() from workflow code would perform configuration I/O during a
# deterministic workflow replay.
_EXECUTION_PLANE_SUPPORTED_NODE_TYPES = execution_plane_supported_node_types()
_SUPPORTED_SCHEMA_VERSIONS = frozenset({"2.0.0", "2.1.0"})
_SPLIT_SCRIPT_NODE_TYPE_NAMES = frozenset({"script_python", "script_bash"})
_FULL_WORKFLOW_DEFINITION_VALIDATION_PATCH = "full-workflow-definition-validation"


def _use_full_workflow_definition_validation() -> bool:
    """Return True for new executions and False during pre-patch replay."""
    if not workflow.in_workflow():
        return True
    return workflow.patched(_FULL_WORKFLOW_DEFINITION_VALIDATION_PATCH)


# Version marker for the loop-wait completion command change. Older histories
# completed waits using the canvas node ID, even though loop waits were started
# with an iteration-specific Temporal activity ID.
LOOP_WAIT_COMPLETION_ACTIVITY_ID_PATCH = "loop-wait-completion-activity-id"

# Version marker for scrubbing echoed credentials out of agent prompts before dispatch.
# Older histories scheduled agentic activities with unredacted prompts; replay must
# keep matching those recorded activity inputs.
AGENT_PROMPT_CREDENTIAL_SCRUB_PATCH = "agent-prompt-credential-scrub"


def _parse_items(items: Any) -> Any:  # noqa: ANN401
    """Parse loop items from string JSON to a list if needed."""
    if isinstance(items, str):
        try:
            return json.loads(items)
        except (json.JSONDecodeError, ValueError):
            return items
    return items


@workflow.defn(name="orchestrator_workflow")
class OrchestratorWorkflow(WorkflowRetryMixin, WorkflowConvergeMixin, WorkflowApprovalMixin, WorkflowFormPromptMixin):
    """Temporal workflow for executing v2 graph-based workflows."""

    @workflow.run
    async def run(
        self,
        workflow_definition: dict[str, Any],
        execution_id: str,
        trigger_node_id: str,
        trigger_inputs: dict[str, Any],
        include_node_results: bool = False,  # noqa: FBT001, FBT002
        request_id: str | None = None,
        pre_resolved_outputs: dict[str, dict[str, Any]] | None = None,
        stop_after_nodes: list[str] | None = None,
        workflow_metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Execute a v2 workflow with concurrent execution and convergence support.

        Concurrent execution is implicit - when multiple edges originate from the same port,
        downstream nodes execute concurrently.

        Args:
            workflow_definition: Complete v2 workflow definition (triggers + nodes + edges)
            execution_id: Internal execution identifier
            trigger_node_id: ID of the trigger node to execute
            trigger_inputs: User-provided inputs for the trigger
            include_node_results: Whether to include full node results in return value (default: False for production)
            request_id: Optional X-Request-Id (UUID) from the originating HTTP request
            pre_resolved_outputs: Optional dict mapping node IDs to pre-computed outputs for single-node testing
            stop_after_nodes: Optional list of node IDs to stop scheduling successors after execution
            workflow_metadata: Optional dict of workflow/execution metadata for expression resolution

        Returns:
            Workflow execution result matching WorkflowResultResponse schema.
            If include_node_results=True, includes full node results for debugging.

        """
        # Note: Activity monitoring (register_activity_monitoring) should be called
        # by the application code BEFORE starting the workflow execution.
        # This keeps the workflow logic independent of infrastructure concerns.
        pending_tasks: dict[str, asyncio.Task[Any]] = {}
        pending_node_cancellation_patch_enabled = False
        try:
            self._validate_workflow_definition(workflow_definition)
            graph = WorkflowGraph.from_dict(workflow_definition)
            self._initialize_state(
                execution_id,
                request_id=request_id,
                pre_resolved_outputs=pre_resolved_outputs,
                stop_after_nodes=stop_after_nodes,
                workflow_metadata=workflow_metadata,
            )
            # Record this before scheduling work. Older histories replay the old
            # cancellation path, while new histories cancel child-owning node tasks
            # before the workflow closes and ParentClosePolicy takes effect.
            pending_node_cancellation_patch_enabled = workflow.patched(_PENDING_NODE_CANCELLATION_PATCH)
            self._workflow_definition = workflow_definition
            self._trigger_node_id = trigger_node_id
            self._runtime_settings = cast(
                "dict[str, Any]",
                await workflow.execute_local_activity(
                    ActivityName.FETCH_RUNTIME_SETTINGS,
                    activity_id="__internal__fetch_runtime_settings",
                    start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
                ),
            )

            self._build_converge_branch_nodes_index(graph)
            # Scope skips non-trigger nodes; _execute_trigger handles trigger skipping separately.
            self._apply_execution_scope(graph)
            await self._prepare_retry(graph)

            await self._execute_trigger(trigger_node_id, trigger_inputs, graph, pending_tasks)
            await self._process_pending_tasks(pending_tasks, graph)
            self._cleanup_timeout_tasks()
            self._mark_remaining_unreachable_nodes(graph)

            if self._detached_nodes:
                await self._expire_remaining_approvals(graph)
                await self._expire_remaining_form_prompts(graph)

            return self._build_result(execution_id, include_node_results)

        except asyncio.CancelledError:
            workflow.logger.info(
                "Workflow cancelled, cleaning up pending approvals, form prompts, and agentic invocations"
            )
            await self._cancel_execution_plane_work_nodes(
                list(self._active_ep_nodes),
                reason="Workflow cancelled",
            )
            await self._cancel_pending_nodes_on_workflow_cancellation(
                pending_tasks,
                patch_enabled=pending_node_cancellation_patch_enabled,
            )
            await self._cancel_approval_requests()
            await self._cancel_form_prompts()
            await self._cancel_agentic_invocations()
            raise

    def _initialize_state(
        self,
        execution_id: str,
        request_id: str | None = None,
        pre_resolved_outputs: dict[str, dict[str, Any]] | None = None,
        stop_after_nodes: list[str] | None = None,
        workflow_metadata: dict[str, Any] | None = None,
    ) -> None:
        """Initialize all workflow state for a new execution."""
        self.execution_id = execution_id
        self.request_id = request_id
        self.resolver = NamespaceResolver()

        self._project_id: str = ""
        self._created_by_user_id: str = ""
        self._sub_workflow_depth: int = 0
        # Declared before the namespace loop below, which registers every metadata
        # key except "retry" — see WorkflowRetryMixin._initialize_state for why
        # that ordering is load-bearing.
        super()._initialize_state(execution_id, request_id, pre_resolved_outputs, stop_after_nodes, workflow_metadata)
        if workflow_metadata:
            for ns_key, ns_data in workflow_metadata.items():
                if ns_key == "retry":
                    continue
                self.resolver.set_namespace(ns_key, ns_data)
            wf_ctx = workflow_metadata.get("workflow_context", {})
            self._project_id = wf_ctx.get("workflow", {}).get("project_id", "")
            self._created_by_user_id = wf_ctx.get("execution", {}).get("created_by_user_id", "")
            depth = workflow_metadata.get("sub_workflow_depth", 0)
            self._sub_workflow_depth = depth if isinstance(depth, int) else 0

        self.node_inputs: dict[str, dict[str, Any]] = {}
        # Keep historical I/O for nodes that execute repeatedly in a loop. The
        # current namespace is intentionally overwritten on every iteration for
        # expression evaluation, but activity synchronization needs the value
        # belonging to the specific iteration it is persisting.
        self.activity_input_history: dict[str, list[dict[str, Any]]] = {}
        self.activity_output_history: dict[str, list[dict[str, Any]]] = {}
        self.node_control_data: dict[str, dict[str, Any]] = {}
        self.skipped_nodes: set[str] = set()
        self.failed_nodes: dict[str, str] = {}
        self.failed_node_temporal_ids: dict[str, str] = {}
        self.loop_state: dict[str, LoopState] = {}
        self.loop_body_map: dict[str, str] = {}
        self.loop_iteration_results: dict[str, dict[str, list[Any]]] = {}
        self._timeout_tasks: dict[str, asyncio.Task[Any]] = {}
        self._timed_out_converge_nodes: set[str] = set()
        self._detached_nodes: set[str] = set()
        self._active_ep_nodes: set[str] = set()
        self._converge_branch_nodes: dict[str, set[str]] = {}
        self._cof_failed_nodes: set[str] = set()
        self._secret_values: set[str] = set()
        self._has_unhandled_failure: bool = False
        self._cancelled_node: str | None = None
        # Sub-workflow nodes whose child was cancelled: cancelled *steps* that stay in
        # failed_nodes for flow-control but are surfaced as CANCELLED (not FAILED) and do
        # not cancel the whole parent run (unlike _cancelled_node).
        self._cancelled_step_nodes: set[str] = set()
        self._runtime_settings = {}  # populated by run() after settings fetch
        self.pre_resolved_outputs: dict[str, dict[str, Any]] = pre_resolved_outputs or {}
        self.stop_after_nodes: set[str] = set(stop_after_nodes) if stop_after_nodes else set()

    def _skip_unselected_triggers(self, trigger_node_id: str, graph: WorkflowGraph) -> None:
        """Mark unselected triggers as skipped and propagate to their exclusive downstream nodes."""
        for other_trigger in graph.get_trigger_nodes():
            if other_trigger.id != trigger_node_id:
                self.skipped_nodes.add(other_trigger.id)
                workflow.logger.info(f"Trigger {other_trigger.id} marked as skipped (not selected)")
                self._mark_downstream_as_skipped(other_trigger.id, graph)

    def _apply_execution_scope(self, graph: WorkflowGraph) -> None:
        """Restrict test executions to only ancestor nodes of the target.

        For workflows with parallel branches, this prevents unrelated branches
        from executing when only one branch leads to the target node.
        """
        if not self.stop_after_nodes:
            return
        scope: set[str] = set()
        for target_id in self.stop_after_nodes:
            scope |= self._collect_ancestors(target_id, graph)
        skipped: set[str] = set()
        for node in graph.get_all_nodes():
            if not node.type.endswith("_trigger") and node.id not in scope:
                self.skipped_nodes.add(node.id)
                skipped.add(node.id)
        if skipped:
            workflow.logger.info(f"Nodes skipped (outside execution scope): {skipped}")

    async def _execute_trigger(
        self,
        trigger_node_id: str,
        trigger_inputs: dict[str, Any],
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> None:
        """Execute the trigger node and schedule its successors."""
        trigger_node = graph.get_node(trigger_node_id)
        workflow.logger.info(f"Executing trigger node: {trigger_node.id} (type={trigger_node.type})")

        self._skip_unselected_triggers(trigger_node_id, graph)

        self.node_inputs[trigger_node.id] = trigger_inputs
        self.activity_input_history[trigger_node.id] = [copy.deepcopy(trigger_inputs)]

        # Validate trigger type against allowlist to prevent arbitrary activity dispatch
        if trigger_node.type not in ALLOWED_TRIGGER_TYPES:
            msg = (
                f"Invalid trigger type '{trigger_node.type}'. Allowed types: {', '.join(sorted(ALLOWED_TRIGGER_TYPES))}"
            )
            raise SafeValueError(msg)

        # The trigger still executes on retry-from-failure because it establishes
        # the current run's trigger namespace. Restore only its source timestamps
        # for display; do not restore its output, status, or execution result.
        source_timestamps = getattr(self, "_retry_source_timestamps", {}).get(trigger_node.id)
        if self.retry_context and source_timestamps is not None:
            self._restored_node_timestamps[trigger_node.id] = dict(source_timestamps)

        # Dispatch dynamically by trigger type (activity name matches node type for triggers)
        trigger_result = await workflow.execute_activity(
            trigger_node.type,
            args=[trigger_inputs, trigger_node.outputs],
            activity_id=trigger_node.id,
            start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
        )

        trigger_output = trigger_result.get("output", trigger_result)
        self.resolver.set_namespace("trigger", trigger_output)
        self.resolver.set_namespace(trigger_node.id, trigger_output)
        self.activity_output_history[trigger_node.id] = [copy.deepcopy(trigger_output)]

        await self._schedule_successors(
            completed_node_id=trigger_node.id,
            graph=graph,
            pending_tasks=pending_tasks,
        )

    async def _process_pending_tasks(
        self,
        pending_tasks: dict[str, asyncio.Task[Any]],
        graph: WorkflowGraph,
    ) -> None:
        """Wait for all pending tasks to complete, scheduling successors as they finish."""
        while pending_tasks or self._timed_out_converge_nodes:
            # Cancel pending tasks for nodes that were skipped (by timeout or "any" converge)
            await self._cancel_skipped_pending_tasks(pending_tasks)
            await self._remove_detached_tasks(pending_tasks)

            # Schedule successors of converge nodes that failed with continue_on_failure.
            # Sort by node ID for deterministic replay ordering
            for node_id in sorted(self._timed_out_converge_nodes):
                self._timed_out_converge_nodes.discard(node_id)
                workflow.logger.info(f"Scheduling successors of CoF-failed node {node_id}")
                await self._schedule_successors(node_id, graph, pending_tasks)

            if not pending_tasks:
                break

            # Include timeout tasks so workflow.wait wakes up when a timeout fires,
            # rather than blocking until a pending node completes.
            wait_tasks = [t for _, t in sorted(pending_tasks.items())]
            wait_tasks.extend(t for _, t in sorted(self._timeout_tasks.items()) if not t.done())

            done, _ = await workflow.wait(wait_tasks, return_when=asyncio.FIRST_COMPLETED)

            for task in done:
                await self._process_completed_task(task, pending_tasks, graph)

    async def _process_completed_task(
        self,
        task: asyncio.Task[Any],
        pending_tasks: dict[str, asyncio.Task[Any]],
        graph: WorkflowGraph,
    ) -> None:
        """Handle a single completed task from the asyncio.wait done set."""
        completed_node_id = self._find_node_for_task(task, pending_tasks)
        if not completed_node_id:
            return

        del pending_tasks[completed_node_id]
        self._active_ep_nodes.discard(completed_node_id)

        try:
            output = await task
        except Exception as node_error:  # noqa: BLE001
            node = graph.get_node(completed_node_id)
            app_error = self._extract_application_error(node_error)
            if (
                node.type == NodeType.CONVERGE
                and app_error is not None
                and app_error.type == "RetryConvergeGateFailure"
            ):
                self._fail_converge_node(completed_node_id, app_error.message, graph, pending_tasks)
                return
            cof = resolve_continue_on_failure(node, self._runtime_settings)
            self._handle_node_failure(completed_node_id, node_error, graph, pending_tasks, continue_on_failure=cof)
            await self._maybe_expire_approval(completed_node_id, node, node_error)
            await self._maybe_expire_form_prompt(completed_node_id, node, node_error)
            await self._maybe_cancel_agentic_invocation(node, node_error)
            if cof:
                self._route_failed_node(completed_node_id, node)
                await self._handle_continued_failure(completed_node_id, node, graph, pending_tasks)
            return

        # A node restored from the source run returns normally, but returning is not
        # the same as having run: a restored skip or failure must keep its recorded
        # outcome instead of being republished as a success and having its successors
        # scheduled. The sync service corrects the stored row from the recorded state;
        # this is the in-memory half, which routing and downstream expressions read.
        restored_status = self._restored_node_statuses.get(completed_node_id)
        if restored_status is not None and restored_status != ActivityStatus.COMPLETED.value:
            await self._process_restored_terminal_task(
                completed_node_id,
                restored_status,
                graph,
                pending_tasks,
            )
            return

        completed_output = {**output, "status": "completed"}
        self.resolver.set_namespace(completed_node_id, completed_output)
        self.activity_output_history.setdefault(completed_node_id, []).append(copy.deepcopy(completed_output))
        completed_node = graph.get_node(completed_node_id)
        history_activity_id = self._history_activity_id(completed_node)
        if history_activity_id is not None:
            self.activity_output_history.setdefault(history_activity_id, []).append(copy.deepcopy(completed_output))
        self._record_occurrence_aliases(completed_node_id, output=completed_output)
        workflow.logger.info(f"Node {completed_node_id} completed, pending: {list(pending_tasks.keys())}")
        await self._schedule_successors(completed_node_id=completed_node_id, graph=graph, pending_tasks=pending_tasks)
        await self._cancel_skipped_pending_tasks(pending_tasks)

    async def _process_restored_terminal_task(
        self,
        node_id: str,
        restored_status: str,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> None:
        """Handle a restored node that was skipped or failed in the source run.

        The namespace entry was published by the restore path, carrying the recorded
        status, so it is left as-is rather than overwritten. Successors are not
        scheduled for a restored skip: the source run never ran them, and scheduling
        them would execute work the retry was meant to skip.

        A restored failure propagates the way a live one does, so exclusive
        descendants that never ran stay suppressed. Descendants that recorded
        output are still replayed, or a later converge would treat them as
        skipped and evaluate the gate against the wrong inputs.
        """
        if restored_status == ActivityStatus.SKIPPED.value:
            workflow.logger.info(
                f"Node {node_id} restored as skipped, not scheduling successors",
                extra={"pending": list(pending_tasks.keys())},
            )
            await self._cancel_skipped_pending_tasks(pending_tasks)
            return

        node = graph.get_node(node_id)
        message = self.failed_nodes.get(node_id) or f"Restored from a source run that ended {restored_status}"
        failure = SafeValueError(message)
        cof = resolve_continue_on_failure(node, self._runtime_settings)
        self._handle_node_failure(
            node_id,
            failure,
            graph,
            pending_tasks,
            continue_on_failure=cof,
            restored_output=self._restored_node_outputs.get(node_id),
        )
        if cof:
            self._route_failed_node(node_id, node)
            await self._handle_continued_failure(node_id, node, graph, pending_tasks)
            return
        await self._schedule_restorable_unselected_successors(node_id, graph, pending_tasks)

    async def _schedule_restorable_unselected_successors(
        self,
        node_id: str,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> None:
        """Keep recorded descendants of an unselected failure reachable.

        A restored unselected failure must not execute downstream work against
        output that no longer exists. Descendants with recorded source outcomes
        must stay reachable: ordinary nodes can replay, while loops and controls
        may need to run through their retry-aware execution path. Otherwise a
        later converge can treat the branch as skipped and evaluate the gate
        against the wrong set of inputs. Converges are left to the gate, which
        re-evaluates from the preserved plus new results.
        """
        if not self.retry_context:
            return
        for successor_id in graph.get_successors(node_id):
            if (
                successor_id in self.skipped_nodes
                or successor_id in self.failed_nodes
                or successor_id in pending_tasks
                or self.resolver.has_namespace(successor_id)
            ):
                continue
            successor = graph.get_node(successor_id)
            if successor.type == NodeType.CONVERGE:
                continue
            # Reachability is based on retry-region membership and a recorded
            # terminal source outcome, not on whether the node can be replayed
            # directly. Loops and controls with unknown routing must still reach
            # _execute_node(), which can run their retry-aware path normally.
            if not self._is_retry_traversable_source_node(successor_id, graph):
                continue
            workflow.logger.info(f"Scheduling restored unselected-branch successor {successor_id} from {node_id}")
            pending_tasks[successor_id] = asyncio.create_task(self._execute_node(node=successor, graph=graph))
            self._handle_converge_timeout(successor_id, graph, pending_tasks)

    @staticmethod
    def _find_node_for_task(
        task: asyncio.Task[Any],
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> str | None:
        """Find the node ID associated with a completed task."""
        for nid, t in pending_tasks.items():
            if t == task:
                return nid
        return None

    def _route_failed_node(self, node_id: str, node: ActivityNode) -> None:
        """Set routing for failed nodes so successors follow the correct branch."""
        if node.type == NodeType.LOOP:
            self.node_control_data[node_id] = {"next_port": "complete"}

    def _extract_failure_output(
        self, node_id: str, app_error: ApplicationError | None, graph: WorkflowGraph
    ) -> dict[str, Any]:
        """Build the namespace entry for a failed or cancelled node."""
        if app_error is not None:
            for detail in app_error.details:
                if isinstance(detail, dict) and "output" in detail:
                    return cast("dict[str, Any]", detail["output"])
        node = graph.get_node(node_id)
        workflow.logger.debug(f"No output in ApplicationError.details for node {node_id}, using empty model")
        return self._build_empty_node_output(node)

    def _handle_node_failure(
        self,
        node_id: str,
        error: Exception,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]] | None = None,
        *,
        continue_on_failure: bool = False,
        restored_output: dict[str, Any] | None = None,
    ) -> None:
        """Record a node failure; skip downstream unless continue_on_failure is set.

        ``restored_output`` carries the partial output a node produced before it
        failed in the source run, when this failure was replayed rather than
        re-raised. A live failure recovers the same thing from the executor's
        ``ApplicationError.details``; a restored one has no exception to read it
        from, so without this it would publish the node's declared output model
        instead — losing whatever the source run actually produced. Downstream
        expressions read that output as if the node had just run.
        """
        app_error = self._extract_application_error(error)
        error_message = self._resolve_failure_message(node_id, error, app_error, graph)
        is_cancellation = app_error is not None and app_error.type == "InvocationCancelledError"
        is_cancelled_step = app_error is not None and app_error.type == "SubWorkflowCancelledError"

        # Expression/setup failures can abort before `_record_input_history`.
        # Keep the configured parameters so activity sync can persist them the
        # same way credential/reference failures do after resolution. The canvas
        # ID can still hold a previous loop iteration, so check this occurrence.
        failed_node = graph.get_node(node_id)
        failed_node_temporal_ids = getattr(self, "failed_node_temporal_ids", {})
        failed_node_temporal_ids[node_id] = self._source_temporal_activity_id(failed_node)
        self.failed_node_temporal_ids = failed_node_temporal_ids
        if not self._inputs_recorded_for_current_occurrence(failed_node):
            self._record_input_history(failed_node, failed_node.parameters)

        namespace_entry = self._failure_namespace_entry(app_error, restored_output)

        if not namespace_entry:
            node = graph.get_node(node_id)
            workflow.logger.debug(f"No output in ApplicationError.details for node {node_id}, using empty model")
            namespace_entry = self._build_empty_node_output(node)

        is_cancelled_step = app_error is not None and app_error.type == "SubWorkflowCancelledError"
        self._record_failure_state(
            node_id,
            error_message,
            namespace_entry,
            is_cancellation=is_cancellation,
            is_cancelled_step=is_cancelled_step,
        )
        namespace_entry["error"] = error_message

        self.resolver.set_namespace(node_id, namespace_entry)
        self._record_failure_history(node_id, namespace_entry, graph)
        self._record_occurrence_aliases(node_id, output=namespace_entry)
        self._route_failure_after_recording(
            node_id, graph, is_cancellation=is_cancellation, continue_on_failure=continue_on_failure
        )

        if is_cancellation:
            self._mark_downstream_as_skipped(node_id, graph)
            return

        self._check_converge_successors(node_id, graph, pending_tasks)
        if not continue_on_failure:
            self._propagate_loop_body_failure(node_id, graph, pending_tasks)

    def _record_failure_state(
        self,
        node_id: str,
        error_message: str,
        namespace_entry: dict[str, Any],
        *,
        is_cancellation: bool,
        is_cancelled_step: bool = False,
    ) -> None:
        """Set workflow bookkeeping and output status for a failed node."""
        if is_cancellation:
            namespace_entry["status"] = "cancelled"
            self._cancelled_node = node_id
            workflow.logger.info(f"Node {node_id} cancelled: {error_message}")
            return

        self.failed_nodes[node_id] = error_message
        if is_cancelled_step:
            self._cancelled_step_nodes.add(node_id)
            namespace_entry["status"] = "cancelled"
            workflow.logger.info(f"Node {node_id} sub-workflow cancelled: {error_message}")
        else:
            namespace_entry["status"] = "failed"
            workflow.logger.error(f"Node {node_id} failed: {error_message}")

    def _history_activity_id(self, node: ActivityNode) -> str | None:
        """Return the extra history key for a node whose Temporal activity ID differs from its canvas ID.

        Inside loops, approval and form_prompt activities run under loop-index
        suffixed IDs (``{node_id}_iter_{n}``). The activity sync monitor queries
        I/O by that Temporal ID, so history must also be recorded under it.
        Returns None when the node has no distinct Temporal ID.
        """
        if node.type == NodeType.APPROVAL:
            activity_id = self._approval_activity_id(node.id)
        elif node.type == NodeType.FORM_PROMPT:
            activity_id = self._form_prompt_activity_id(node.id)
        else:
            return None
        return activity_id if activity_id != node.id else None

    def _record_failure_history(
        self,
        node_id: str,
        namespace_entry: dict[str, Any],
        graph: WorkflowGraph,
    ) -> None:
        """Keep failed output available to iteration-specific sync queries."""
        self.activity_output_history.setdefault(node_id, []).append(copy.deepcopy(namespace_entry))
        failed_node = graph.get_node(node_id)
        history_activity_id: str | None = None
        if failed_node.type == NodeType.LOOP:
            loop_state = self.loop_state.get(node_id)
            current_index = loop_state.current_index if loop_state is not None else 0
            history_activity_id = loop_control_activity_id(
                node_id, current_index, self.loop_body_map, self.node_control_data
            )
        else:
            history_activity_id = self._history_activity_id(failed_node)
        if history_activity_id and history_activity_id != node_id:
            self.activity_output_history.setdefault(history_activity_id, []).append(copy.deepcopy(namespace_entry))

    def _record_input_history(self, node: ActivityNode, resolved_parameters: dict[str, Any]) -> None:
        """Keep resolved inputs available to iteration-specific sync queries."""
        self.node_inputs[node.id] = copy.deepcopy(resolved_parameters)
        self.activity_input_history.setdefault(node.id, []).append(copy.deepcopy(resolved_parameters))
        history_activity_id = self._history_activity_id(node)
        if history_activity_id is not None:
            self.activity_input_history.setdefault(history_activity_id, []).append(copy.deepcopy(resolved_parameters))
        self._record_occurrence_aliases(node.id, inputs=self.node_inputs[node.id])

    def _inputs_recorded_for_current_occurrence(self, node: ActivityNode) -> bool:
        """Return True if this loop occurrence already published inputs.

        ``node_inputs`` is keyed by canvas ID and overwritten each iteration, so a
        later loop body can fail during parameter resolution while the map still
        holds the previous occurrence. Temporal IDs are append-only.
        """
        return self._source_temporal_activity_id(node) in self.node_inputs

    def _route_failure_after_recording(
        self,
        node_id: str,
        graph: WorkflowGraph,
        *,
        is_cancellation: bool,
        continue_on_failure: bool,
    ) -> None:
        """Apply downstream routing and continue-on-failure bookkeeping."""
        if is_cancellation:
            return
        if continue_on_failure:
            self._cof_failed_nodes.add(node_id)
            return
        if node_id not in self._converge_branch_nodes:
            self._has_unhandled_failure = True
        self._mark_downstream_as_skipped(node_id, graph)

    def _propagate_loop_body_failure(
        self,
        failed_node_id: str,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]] | None = None,
    ) -> None:
        """Mark the parent loop as failed when a body node fails.

        When a body node fails without continue_on_failure the loop cannot
        complete further iterations.  Marking the loop as failed lets
        downstream converge nodes see the dead branch instead of waiting
        indefinitely for the loop to finish iterating.  Recurses upward
        through nested loops when the parent loop does not absorb the failure.

        Honors the parent loop's own ``continue_on_failure`` setting:
        when true, the loop is routed to its "complete" port and its
        successors are scheduled (via ``_timed_out_converge_nodes``)
        rather than skipped.
        """
        parent_loop_id = self.loop_body_map.get(failed_node_id)
        if parent_loop_id is None or parent_loop_id in self.failed_nodes:
            return

        loop_node = graph.get_node(parent_loop_id)
        cof = resolve_continue_on_failure(loop_node, self._runtime_settings)

        error_msg = f"Loop body node '{failed_node_id}' failed"
        self.failed_nodes[parent_loop_id] = error_msg

        if self.resolver.has_namespace(parent_loop_id):
            ns = self.resolver.get_namespace(parent_loop_id)
            if isinstance(ns, dict):
                ns["status"] = "failed"
                ns["error"] = error_msg

        if cof:
            self._cof_failed_nodes.add(parent_loop_id)
            self.node_control_data[parent_loop_id] = {"next_port": "complete"}
            self._timed_out_converge_nodes.add(parent_loop_id)
            workflow.logger.info(
                f"Loop {parent_loop_id} marked as failed (continue_on_failure) due to body failure: {failed_node_id}"
            )
        else:
            if parent_loop_id not in self._converge_branch_nodes:
                self._has_unhandled_failure = True
            self._mark_downstream_as_skipped(parent_loop_id, graph)
            workflow.logger.info(f"Loop {parent_loop_id} marked as failed due to body failure: {failed_node_id}")

        self._check_converge_successors(parent_loop_id, graph, pending_tasks)
        if not cof:
            self._propagate_loop_body_failure(parent_loop_id, graph, pending_tasks)

    @staticmethod
    def _failure_namespace_entry(
        app_error: ApplicationError | None,
        restored_output: dict[str, Any] | None,
    ) -> dict[str, Any]:
        """Resolve what a failed node publishes to the namespace.

        Three sources, in order: whatever the executor attached to the
        ``ApplicationError``, then the output a replayed failure produced in its
        source run, then nothing — the caller falls back to the node's declared
        output model.
        """
        if app_error is not None:
            for detail in app_error.details:
                if isinstance(detail, dict) and "output" in detail:
                    return cast("dict[str, Any]", detail["output"])
        if restored_output is not None:
            return dict(restored_output)
        return {}

    @staticmethod
    def _extract_application_error(error: Exception) -> ApplicationError | None:
        """Extract ApplicationError from direct or wrapped Temporal activity errors."""
        if isinstance(error, ActivityError) and isinstance(error.cause, ApplicationError):
            return error.cause
        if isinstance(error, ApplicationError):
            return error
        return None

    def _resolve_failure_message(
        self,
        node_id: str,
        error: Exception,
        app_error: ApplicationError | None,
        graph: WorkflowGraph,
    ) -> str:
        """Build a user-facing failure message for node execution errors."""
        is_timeout = isinstance(error, ActivityError) and isinstance(error.cause, TemporalTimeoutError)
        if is_timeout:
            node = graph.get_node(node_id)
            # For form_prompt and approval nodes, use response/decision window instead of node timeout
            if node.type == NodeType.FORM_PROMPT:
                timeout_seconds = resolve_form_prompt_response_window(node, self._runtime_settings)
            elif node.type == NodeType.APPROVAL:
                timeout_seconds = resolve_decision_window(node, self._runtime_settings)
            else:
                timeout_seconds = resolve_timeout(node, self._runtime_settings)
            node_name = node.name or node.id
            return build_timeout_error_message(
                step_name=node_name,
                is_agentic=node.type == NodeType.AGENTIC,
                timeout_seconds=timeout_seconds,
            )
        if app_error is not None:
            return app_error.message or str(app_error)
        return str(error)

    async def _maybe_cancel_agentic_invocation(
        self,
        node: ActivityNode,
        error: Exception,
    ) -> None:
        """Best-effort cancel a running agentic invocation when its node times out."""
        if node.type != NodeType.AGENTIC:
            return
        if not (isinstance(error, ActivityError) and isinstance(error.cause, TemporalTimeoutError)):
            return
        await self._cancel_agentic_invocations(node_id=node.id, reason="Node timeout")

    async def _cancel_agentic_invocations(self, node_id: str | None = None, reason: str = "Workflow cancelled") -> None:
        """Best-effort cancel running agentic invocations for this execution.

        Args:
            node_id: When set, cancel only the invocation for this node (timeout case).
                When None, cancel all running agentic invocations (workflow cancellation).
            reason: Cancellation reason passed to the orchestrator.

        """
        try:
            args: list[Any] = [self.execution_id, node_id, reason]
            await asyncio.shield(
                workflow.execute_activity(
                    ActivityName.CANCEL_AGENTIC,
                    args=args,
                    activity_id=f"__internal__cancel_agentic_{node_id or 'all'}",
                    start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
                    retry_policy=RetryPolicy(maximum_attempts=1),
                )
            )
        except Exception:  # noqa: BLE001
            # workflow.logger is a stdlib Logger, so structured fields must go
            # through extra={}. A bare kwarg raises TypeError here, and because
            # this runs inside the workflow, that failure fails the workflow task
            # itself -- Temporal then retries the activation forever and the
            # execution never leaves RUNNING. Ref: AAP-88614.
            workflow.logger.warning(
                "Failed to cancel agentic invocations (best-effort)",
                extra={"node_id": node_id},
            )

    def _build_empty_node_output(self, node: ActivityNode) -> dict[str, Any]:
        """Build an empty output dict for a node type using its output model."""
        output_model_class = NODE_OUTPUT_MODELS.get(node.type)
        if output_model_class:
            return self._build_failure_output(output_model_class, node.outputs)
        return {}

    async def _handle_continued_failure(
        self,
        node_id: str,
        node: ActivityNode,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> None:
        """Schedule successors after a node failure when continue_on_failure is true.

        For approval nodes, validates and applies fallback_decision routing before
        scheduling successors. Raises ApplicationError for invalid fallback_decision.

        For form_prompt nodes, validates and applies fallback_decision routing (submitted/fallback).
        """
        if node.type == NodeType.APPROVAL:
            # Apply fallback_decision routing
            resolved = self.node_inputs.get(node_id, node.parameters)
            fallback = resolved.get("fallback_decision", "reject")
            if fallback not in {"approve", "reject"}:
                msg = f"Invalid fallback_decision '{fallback}' on node {node_id}: must be 'approve' or 'reject'"
                raise ApplicationError(msg, type="ConfigError", non_retryable=True)
            port = "approved" if fallback == "approve" else "rejected"
            self.node_control_data[node_id] = {"next_port": port}
        elif node.type == NodeType.FORM_PROMPT:
            # Apply fallback_decision routing
            resolved = self.node_inputs.get(node_id, node.parameters)
            fallback = resolved.get("fallback_decision", "fallback")
            if fallback not in {"submit", "fallback"}:
                msg = f"Invalid fallback_decision '{fallback}' on node {node_id}: must be 'submit' or 'fallback'"
                raise ApplicationError(msg, type="ConfigError", non_retryable=True)
            port = "submitted" if fallback == "submit" else "fallback"
            self.node_control_data[node_id] = {"next_port": port}
        await self._schedule_successors(node_id, graph, pending_tasks)
        await self._cancel_skipped_pending_tasks(pending_tasks)

    async def _cancel_skipped_pending_tasks(
        self,
        pending_tasks: dict[str, asyncio.Task[Any]],
        *,
        reason: str = "Workflow step skipped",
    ) -> None:
        """Cancel pending tasks for nodes that were marked as skipped."""
        skipped_pending = [nid for nid in pending_tasks if nid in self.skipped_nodes]
        await self._cancel_execution_plane_work_nodes(skipped_pending, reason=reason)
        for nid in skipped_pending:
            pending_tasks[nid].cancel()
            del pending_tasks[nid]
            workflow.logger.info(f"Cancelled pending task for skipped node {nid}")

    def _detach_in_flight_predecessors(
        self, node_id: str, graph: WorkflowGraph, pending_tasks: dict[str, asyncio.Task[Any]]
    ) -> None:
        """Mark in-flight predecessors as detached when a converge node fails."""
        for pred_id in graph.get_predecessors(node_id):
            if (
                pred_id in pending_tasks
                and not self.resolver.has_namespace(pred_id)
                and not self._is_selected_retry_path_node(pred_id, graph)
            ):
                self._detached_nodes.add(pred_id)

    async def _remove_detached_tasks(
        self,
        pending_tasks: dict[str, asyncio.Task[Any]],
        *,
        reason: str = "Workflow step detached",
    ) -> None:
        """Remove detached in-flight tasks from the main loop without cancelling them.

        When a converge node fires (ANY) or fails, in-flight predecessors keep
        running in Temporal but no longer block the workflow from completing.
        """
        detached = [nid for nid in pending_tasks if nid in self._detached_nodes]
        await self._cancel_execution_plane_work_nodes(detached, reason=reason)
        for nid in detached:
            del pending_tasks[nid]
            workflow.logger.info(f"Detached in-flight node {nid} from main loop (converge fired)")

    async def _cancel_execution_plane_work_nodes(self, node_ids: list[str], *, reason: str) -> None:
        """Best-effort cancel Execution Plane work for active EP-capable nodes."""
        active_node_ids = [node_id for node_id in node_ids if node_id in self._active_ep_nodes]
        if not active_node_ids:
            return

        try:
            cleanup_activity_id = uuid5(
                UUID(self.execution_id),
                f"cancel-execution-plane:{','.join(sorted(active_node_ids))}",
            )
            await asyncio.shield(
                workflow.execute_activity(
                    cancel_execution_plane_work_activity,
                    args=[self.execution_id, active_node_ids, reason],
                    activity_id=f"__internal__cancel_ep_{cleanup_activity_id}",
                    start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
                    retry_policy=RetryPolicy(maximum_attempts=1),
                )
            )
        except Exception:  # noqa: BLE001
            workflow.logger.warning(
                "Failed to cancel Execution Plane work (best-effort)",
                extra={"node_ids": active_node_ids, "reason": reason},
            )
        finally:
            for node_id in active_node_ids:
                self._active_ep_nodes.discard(node_id)

    def _cleanup_timeout_tasks(self) -> None:
        """Cancel any remaining converge timeout background tasks."""
        for task in self._timeout_tasks.values():
            task.cancel()
        self._timeout_tasks.clear()

    async def _cancel_pending_nodes_on_workflow_cancellation(
        self,
        pending_tasks: dict[str, asyncio.Task[Any]],
        *,
        patch_enabled: bool,
    ) -> None:
        """Cancel and join in-flight graph nodes when the workflow itself is cancelled."""
        if not patch_enabled:
            return
        for task in pending_tasks.values():
            if not task.done():
                task.cancel()
        if pending_tasks:
            await asyncio.gather(*pending_tasks.values(), return_exceptions=True)
        self._cleanup_timeout_tasks()

    def _build_result(self, execution_id: str, include_node_results: bool) -> dict[str, Any]:  # noqa: FBT001
        """Build the final workflow execution result."""
        node_outputs = self.resolver.get_all_namespaces()
        # _has_unhandled_failure tracks whether any failure was NOT absorbed by
        # continue_on_failure.  For nodes in a parallel branch the flag is deferred
        # to the converge node: CoF absorbs it, no-CoF sets the flag directly, and
        # a successful converge reconciles any unabsorbed branch failures.  Nodes
        # outside any parallel branch set the flag eagerly on failure.
        if self._cancelled_node is not None:
            workflow_status = "cancelled"
        elif self._has_unhandled_failure:
            workflow_status = "failed"
        elif self.failed_nodes:
            workflow_status = "completed_with_errors"
        else:
            workflow_status = "completed"

        declared_outputs = None
        if workflow_status in {"completed", "completed_with_errors"}:
            declared_outputs = self._build_declared_outputs()

        result = {
            "status": workflow_status,
            "execution_id": execution_id,
            "activity_outputs": (
                {k: self._scrub_data(v) for k, v in node_outputs.items()} if include_node_results else {}
            ),
            "activity_inputs": (
                {k: self._scrub_data(v) for k, v in self.node_inputs.items()} if include_node_results else {}
            ),
            "failed_activity_inputs": {
                node_id: self._scrub_data(self.node_inputs[node_id])
                for node_id in self.failed_nodes
                if node_id in self.node_inputs
            },
            "failed_activity_occurrences": {
                node_id: temporal_id
                for node_id, temporal_id in getattr(self, "failed_node_temporal_ids", {}).items()
                if node_id in self.failed_nodes and temporal_id != node_id
            },
            "completed_activities": list(node_outputs.keys()),
            "completed_nodes": self._completed_node_ids(),
            # Mirror the two queries so the completion payload (the finalizer's
            # fallback when get_failed_nodes / get_cancelled_step_nodes time out)
            # agrees with them: cancelled steps are excluded from failed_activities
            # and reported under cancelled_activities, so a query-failure fallback
            # never persists a cancelled step as FAILED.
            "failed_activities": self.get_failed_nodes(),
            "cancelled_activities": self.get_cancelled_step_nodes(),
        }
        if workflow.patched(_DETACHED_NODES_RESULT_PATCH):
            result["detached_nodes"] = sorted(self.get_detached_nodes())
        if declared_outputs is not None:
            result["declared_outputs"] = declared_outputs
        return result

    def _build_declared_outputs(self) -> dict[str, Any] | None:
        """Resolve the selected SubWorkflow Trigger's public output contract."""
        definition = getattr(self, "_workflow_definition", {})
        trigger_id = getattr(self, "_trigger_node_id", None)
        triggers = definition.get("triggers", []) if isinstance(definition, dict) else []
        trigger = next(
            (
                item
                for item in triggers
                if isinstance(item, dict) and item.get("id") == trigger_id and item.get("type") == "subworkflow_trigger"
            ),
            None,
        )
        parameters = trigger.get("parameters", {}) if isinstance(trigger, dict) else {}
        output_schema = parameters.get("output_schema") if isinstance(parameters, dict) else None
        if not isinstance(output_schema, dict):
            return None

        output_mapping = parameters.get("output_mapping") if isinstance(parameters, dict) else None
        if output_mapping is not None and not isinstance(output_mapping, dict):
            message = "Sub-workflow output_mapping must be an object"
            raise ApplicationError(
                message,
                type="SubWorkflowOutputContractError",
                non_retryable=True,
            )

        workflow_nodes = definition.get("nodes", []) if isinstance(definition, dict) else []
        source_step_ids = {
            node["id"] for node in workflow_nodes if isinstance(node, dict) and isinstance(node.get("id"), str)
        }
        try:
            return apply_declared_output_mapping(
                self.resolver,
                output_schema,
                output_mapping,
                skipped_source_ids=self.skipped_nodes,
                source_step_ids=source_step_ids,
            )
        except DeclaredOutputContractError as exc:
            message = f"Sub-workflow output contract violation: {exc}"
            raise ApplicationError(
                message,
                type="SubWorkflowOutputContractError",
                non_retryable=True,
            ) from exc

    async def _schedule_successors(
        self,
        completed_node_id: str,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> None:
        """Schedule successor nodes for execution if their dependencies are met.

        For control flow nodes (condition, loop), uses control data to determine
        which output port to follow.

        Args:
            completed_node_id: Node that just completed
            graph: Workflow graph
            pending_tasks: Currently executing tasks

        """
        from_port = self._determine_output_port(completed_node_id)
        completed_node = graph.get_node(completed_node_id)

        # Control-flow nodes must always have routing port data
        if from_port is None and completed_node.type in PORT_ROUTED_NODE_TYPES:
            workflow.logger.warning(
                f"Control-flow node {completed_node_id} (type={completed_node.type}) "
                f"has no routing port — returning all successors"
            )

        # Handle branch skipping for control-flow nodes
        if from_port and completed_node.type in BRANCH_SKIPPING_NODE_TYPES:
            self._skip_non_taken_branches(completed_node_id, from_port, graph)

        # Stop after nodes: return after branch-skipping but before scheduling successors
        if completed_node_id in self.stop_after_nodes:
            return

        successors = graph.get_next_activities_by_port(completed_node_id, from_port)
        is_loop_iterate = completed_node.type == NodeType.LOOP and from_port == "iterate"

        if is_loop_iterate:
            self._setup_loop_namespace(completed_node_id)

        for successor in successors:
            # Track loop body membership (side effect, separate from skip check)
            self._track_loop_body(successor.id, completed_node_id, is_loop_iterate)

            if self._should_skip_successor(successor, completed_node_id, is_loop_iterate, pending_tasks, graph):
                continue

            # Disabled nodes are skipped but their successors still execute
            if getattr(successor.settings, "disabled", None):
                self.skipped_nodes.add(successor.id)
                self.resolver.set_namespace(successor.id, {})
                workflow.logger.info(f"Node {successor.id} is disabled — skipping, scheduling its successors")
                await self._schedule_successors(successor.id, graph, pending_tasks)
                continue

            # All dependencies met — schedule execution
            workflow.logger.info(f"Scheduling node: {successor.id} (type: {successor.type})")
            task = asyncio.create_task(self._execute_node(node=successor, graph=graph))
            pending_tasks[successor.id] = task
            if successor.type in _EXECUTION_PLANE_SUPPORTED_NODE_TYPES:
                self._active_ep_nodes.add(successor.id)
            self._handle_converge_timeout(successor.id, graph, pending_tasks)

        # Check if a loop body just completed and needs re-iteration
        self._check_loop_body_completion(completed_node_id, graph, pending_tasks)

    def _skip_non_taken_branches(
        self,
        condition_node_id: str,
        taken_port: str,
        graph: WorkflowGraph,
    ) -> None:
        """Mark successors on non-taken condition branches as skipped."""
        workflow.logger.info(f"Condition node {condition_node_id} routing via port: {taken_port}")
        taken_successors = {
            edge["to"] for edge in graph.get_outgoing_edges(condition_node_id) if edge.get("from_port") == taken_port
        }
        for edge in graph.get_outgoing_edges(condition_node_id):
            edge_port = edge.get("from_port")
            if edge_port and edge_port != taken_port:
                skipped_successor = edge["to"]
                if skipped_successor in taken_successors:
                    continue
                if skipped_successor not in self.skipped_nodes:
                    self.skipped_nodes.add(skipped_successor)
                    workflow.logger.info(
                        f"Node {skipped_successor} marked as skipped (on non-taken port '{edge_port}')"
                    )
                    self._mark_downstream_as_skipped(skipped_successor, graph)

    def _setup_loop_namespace(self, loop_node_id: str) -> None:
        """Set up the loop namespace with current iteration data."""
        control_data = self.node_control_data.get(loop_node_id, {})
        current_index = control_data.get("current_index")
        loop_data: dict[str, Any] = {"index": current_index}
        loop_state = self.loop_state.get(loop_node_id)
        if (
            isinstance(loop_state, ForEachLoopState)
            and isinstance(current_index, int)
            and 0 <= current_index < len(loop_state.items)
        ):
            loop_data["item"] = loop_state.items[current_index]

        if not self.resolver.has_namespace("loop"):
            self.resolver.set_namespace("loop", {})
        self.resolver.get_namespace("loop")[loop_node_id] = loop_data
        workflow.logger.info(f"Set loop namespace loop.{loop_node_id}: {loop_data}")

    def _track_loop_body(self, successor_id: str, completed_node_id: str, is_loop_iterate: bool) -> None:  # noqa: FBT001
        """Track loop body membership for a successor node."""
        if is_loop_iterate:
            self.loop_body_map[successor_id] = completed_node_id
        elif completed_node_id in self.loop_body_map:
            parent_loop_id = self.loop_body_map[completed_node_id]
            # A loop body's feedback edge points back to its controller. Keep
            # that controller's existing parent when it is itself nested; replacing
            # it with itself loses the outer iteration from retry paths. Root loops
            # still get the self-entry used to guard their pending controller task.
            if successor_id != parent_loop_id or successor_id not in self.loop_body_map:
                self.loop_body_map[successor_id] = parent_loop_id
                workflow.logger.info(f"Node {successor_id} transitively marked as loop body of {parent_loop_id}")

    def _should_skip_successor(
        self,
        successor: ActivityNode,
        completed_node_id: str,
        is_loop_iterate: bool,  # noqa: FBT001
        pending_tasks: dict[str, asyncio.Task[Any]],
        graph: WorkflowGraph,
    ) -> bool:
        """Check whether a successor should be skipped (not scheduled).

        Side effects: marks remaining predecessors as skipped when an
        'any' converge is satisfied.
        """
        node_id = successor.id

        if (
            node_id in self.skipped_nodes
            or node_id in pending_tasks
            or (
                self.resolver.has_namespace(node_id)
                and not is_loop_iterate
                and completed_node_id not in self.loop_body_map
            )
        ):
            return True

        if successor.type == NodeType.CONVERGE:
            # A converge must reach its gate on every path, including a retry.
            # It compares the source occurrence only after enough predecessor
            # state is available; returning False early would release successors
            # before sibling branches have finished restoring.
            return self._handle_converge_successor(node_id, successor, graph, pending_tasks)

        return False

    def _check_loop_body_completion(
        self,
        completed_node_id: str,
        graph: WorkflowGraph,
        pending_tasks: dict[str, asyncio.Task[Any]],
    ) -> None:
        """Check if a loop body just completed and the loop should re-iterate."""
        if completed_node_id not in self.loop_body_map:
            return

        parent_loop_id = self.loop_body_map[completed_node_id]
        if parent_loop_id in self.failed_nodes:
            return
        if self._loop_body_complete(parent_loop_id) and not self._loop_has_pending_nodes(parent_loop_id, pending_tasks):
            self._clear_loop_body(parent_loop_id)
            loop_node = graph.get_node(parent_loop_id)
            workflow.logger.info(f"Re-executing loop node: {parent_loop_id}")
            task = asyncio.create_task(self._execute_node(node=loop_node, graph=graph))
            pending_tasks[parent_loop_id] = task

    def _determine_output_port(self, node_id: str) -> str | None:
        """Determine which output port to follow based on control data.

        Control flow nodes (condition, loop) include routing information in their
        control data. This method extracts the "next_port" field to determine
        which edges to follow.

        Args:
            node_id: Node that just completed

        Returns:
            Port name to follow (e.g., "true", "false", "iterate", "complete"),
            or None for nodes without port-based routing (executor nodes)

        """
        control_data = self.node_control_data.get(node_id)

        if control_data and "next_port" in control_data:
            return str(control_data["next_port"])

        # No control data = no port-based routing (regular executor node)
        return None

    def _evaluate_predecessor(self, pred_id: str, graph: WorkflowGraph) -> bool | None:
        """Evaluate a single predecessor for convergence.

        Returns:
            True if the predecessor counts as completed,
            False if it is still pending (not yet in a terminal state),
            None if it should be skipped (already skipped or unreachable).

        """
        if pred_id in self.skipped_nodes:
            return None

        if pred_id in self.failed_nodes:
            if pred_id in self._cof_failed_nodes:
                return True
            return None

        if self.resolver.has_namespace(pred_id):
            return not self._is_loop_still_iterating(pred_id)

        if self._is_unreachable(pred_id, graph):
            self.skipped_nodes.add(pred_id)
            workflow.logger.info(f"Node {pred_id} marked as skipped (transitively unreachable)")
            return None

        return False

    def _are_predecessors_complete(self, node_id: str, graph: WorkflowGraph) -> bool:
        """Check if predecessors of a converge node satisfy its convergence strategy.

        Strategy "all" (default): waits for every predecessor to complete or be skipped.
        Strategy "any": waits for at least ``n_required`` predecessors to complete.

        For conditional branching, skipped predecessors (on non-taken branches)
        are ignored using transitive skip detection.

        Args:
            node_id: Converge node ID to check
            graph: Workflow graph

        Returns:
            True if the convergence condition is satisfied

        """
        predecessor_ids = graph.get_predecessors(node_id)
        node = graph.get_node(node_id)
        strategy = node.parameters.get("strategy", ConvergeStrategy.ALL)
        n_required = node.parameters.get("n_required")

        completed_count = 0

        for pred_id in predecessor_ids:
            if (
                strategy == ConvergeStrategy.ALL
                and pred_id in self.failed_nodes
                and pred_id not in self._cof_failed_nodes
            ):
                return False

            result = self._evaluate_predecessor(pred_id, graph)
            if result is True:
                completed_count += 1
            elif result is False and strategy == ConvergeStrategy.ALL:
                return False

        if strategy == ConvergeStrategy.ANY:
            if n_required is None:
                workflow.logger.error(f"Converge node {node_id} has strategy='any' but no n_required")
                return False
            return completed_count >= int(n_required)

        return True

    def _is_unreachable(self, node_id: str, graph: WorkflowGraph) -> bool:
        """Check if a node is unreachable due to all predecessors being skipped.

        A node is unreachable if every path from it back to a root passes through
        a skipped or failed node. The algorithm does a backwards DFS from node_id.

        A completed predecessor proves reachability only if there is still a
        forward path from it to node_id through non-skipped/non-failed nodes.
        Without that check, a completed node on a different condition branch
        could falsely indicate reachability.

        Args:
            node_id: Node to check
            graph: Workflow graph

        Returns:
            True if node is unreachable (all paths blocked by skipped/failed nodes)

        """
        visited: set[str] = set()
        stack = [node_id]

        while stack:
            current = stack.pop()
            if current in visited:
                continue
            visited.add(current)

            if current in self.skipped_nodes or current in self.failed_nodes:
                continue  # This path is blocked, check remaining paths

            # A completed predecessor proves reachability only if it can
            # actually reach node_id through non-blocked edges.  We verify
            # this with a forward has_path check (cheap for nearby nodes).
            if current != node_id and self.resolver.has_namespace(current) and current not in self.failed_nodes:
                if graph.has_forward_path(current, node_id, self.skipped_nodes | set(self.failed_nodes.keys())):
                    return False
                # Completed but no forward path to target — keep searching
                continue

            predecessors = graph.get_predecessors(current)
            if not predecessors:
                # Reached a root node that is not skipped/failed → reachable
                return False

            stack.extend(predecessors)

        # All explored paths lead to skipped/failed nodes → unreachable
        return True

    def _mark_downstream_as_skipped(
        self, start_node_id: str, graph: WorkflowGraph, boundary: set[str] | None = None
    ) -> None:
        """Eagerly mark downstream nodes as skipped via BFS propagation.

        Starting from a skipped node, propagate the skipped status to all
        downstream nodes whose ALL predecessors are already skipped.

        Converge nodes are excluded — their fate is determined by
        ``_check_converge_successors`` / ``_evaluate_converge_failure``
        based on the node's strategy (ALL/ANY).

        When ``boundary`` is provided, only nodes within that set are eligible
        for skipping.  This prevents converge cancellation from propagating to
        nodes that branch off a cancelled predecessor but are not part of the
        converge's parallel section.

        Args:
            start_node_id: Node that was just marked as skipped
            graph: Workflow graph
            boundary: Optional set of node IDs to restrict propagation to

        """
        queue = collections.deque([start_node_id])

        while queue:
            node_id = queue.popleft()

            # Get all immediate successors
            successors = graph.get_successors(node_id)
            for succ_id in successors:
                # Skip if already processed
                if (
                    succ_id in self.skipped_nodes
                    or succ_id in self.failed_nodes
                    or self.resolver.has_namespace(succ_id)
                ):
                    continue

                # Converge nodes have strategy-aware failure logic;
                # let _check_converge_successors handle them.
                succ_node = graph.get_node(succ_id)
                if succ_node.type == NodeType.CONVERGE:
                    continue

                # Keep source-recorded nodes in the retry-restorable region
                # reachable. Some (loops and controls with unknown routing) must
                # run through _execute_node() instead of being directly replayed.
                if self._is_retry_traversable_source_node(succ_id, graph):
                    continue

                if boundary is not None and succ_id not in boundary:
                    continue

                # Check if ALL predecessors of this successor are skipped or failed
                pred_ids = graph.get_predecessors(succ_id)
                all_skipped = all(pred_id in self.skipped_nodes or pred_id in self.failed_nodes for pred_id in pred_ids)

                if all_skipped:
                    self.skipped_nodes.add(succ_id)
                    workflow.logger.info(f"Node {succ_id} marked as skipped (all predecessors skipped)")
                    queue.append(succ_id)  # Propagate further

    def _mark_remaining_unreachable_nodes(self, graph: WorkflowGraph) -> None:
        """Mark any remaining unreachable nodes as skipped.

        After workflow execution completes, any node that wasn't executed
        must be unreachable and should be marked as skipped.

        This catches any nodes that weren't marked during eager propagation due
        to timing (e.g., when branches converge and one branch finishes before
        the other starts).

        Args:
            graph: Workflow graph

        """
        # Get all activity nodes (excluding triggers)
        all_nodes = [node for node in graph.get_all_nodes() if not node.type.endswith("_trigger")]

        for node in all_nodes:
            node_id = node.id

            # Skip if already executed, marked, or detached (still running in Temporal)
            if self.resolver.has_namespace(node_id) or node_id in self.skipped_nodes:
                continue
            if node_id in self._detached_nodes:
                continue

            # If workflow is done and node didn't execute, it's unreachable
            self.skipped_nodes.add(node_id)
            workflow.logger.info(f"Node {node_id} marked as skipped (final pass - unreachable)")

    def _loop_body_complete(self, loop_id: str) -> bool:
        """Check if all loop body nodes have completed.

        For nested loops: a loop node in the body is only considered complete
        if its last routing was to the "complete" port (not "iterate").

        Args:
            loop_id: Loop node ID

        Returns:
            True if all loop body nodes have completed

        """
        # Find all loop body nodes (those mapped to this loop)
        loop_body_nodes = [node_id for node_id, parent in self.loop_body_map.items() if parent == loop_id]

        if not loop_body_nodes:
            # No body nodes tracked — either the body was already cleared for
            # re-iteration (normal), or all body nodes were skipped. In both
            # cases, return False so we don't trigger a spurious re-iteration;
            # _check_loop_body_completion already handles the cleared case.
            return False

        # Check if all have completed
        for node_id in loop_body_nodes:
            if not self.resolver.has_namespace(node_id):
                return False

            # If this body node is itself a loop, check that it finished all iterations
            # (routed to "complete" port on its last execution)
            control_data = self.node_control_data.get(node_id, {})
            if control_data.get("next_port") == "iterate":
                # This loop is still iterating, so the parent loop body is NOT complete
                return False

        return True

    def _loop_has_pending_nodes(self, loop_id: str, pending_tasks: dict[str, asyncio.Task[Any]]) -> bool:
        """Check if any loop body nodes are still pending execution.

        Args:
            loop_id: Loop node ID
            pending_tasks: Currently executing tasks

        Returns:
            True if any loop body nodes are pending

        """
        # Find all loop body nodes
        loop_body_nodes = [node_id for node_id, parent in self.loop_body_map.items() if parent == loop_id]

        # The feedback edge schedules the controller itself. For a nested loop,
        # its parent mapping must remain intact, so it is not necessarily present
        # among its own body nodes while that task is pending.
        return loop_id in pending_tasks or any(node_id in pending_tasks for node_id in loop_body_nodes)

    def _clear_loop_body(self, loop_id: str) -> None:
        """Clear loop body nodes from tracking to allow re-execution.

        Collects iteration results for aggregation. Results remain in resolver
        for query access (sync service), and the last iteration's result persists.

        Args:
            loop_id: Loop node ID

        """
        # Initialize iteration_results for this loop if not exists
        if loop_id not in self.loop_iteration_results:
            self.loop_iteration_results[loop_id] = {}

        # Find all loop body nodes
        loop_body_nodes = [node_id for node_id, parent in self.loop_body_map.items() if parent == loop_id]

        # Collect iteration results for aggregation
        loop_results = self.loop_iteration_results[loop_id]

        for node_id in loop_body_nodes:
            if not self.resolver.has_namespace(node_id):
                continue  # Skip nodes that didn't execute (e.g., skipped by condition)
            node_result = self.resolver.get_namespace(node_id)
            if isinstance(node_result, dict):
                for field_name, field_value in node_result.items():
                    namespaced_key = f"{node_id}.{field_name}"
                    if namespaced_key not in loop_results:
                        loop_results[namespaced_key] = []
                    loop_results[namespaced_key].append(field_value)

        # Clear from loop_body_map to allow fresh tracking on next iteration.
        # Also reset loop_state / iteration_results for body nodes that are
        # themselves loops so nested loops re-initialize when the outer loop
        # advances to the next iteration.
        for node_id in loop_body_nodes:
            del self.loop_body_map[node_id]
            self.loop_state.pop(node_id, None)
            self.loop_iteration_results.pop(node_id, None)

        workflow.logger.info(f"Cleared {len(loop_body_nodes)} loop body nodes from tracking for loop {loop_id}")

    # Seconds added to start_to_close_timeout above the operational deadline so the
    # activity's internal timeout always fires before Temporal cancels the attempt.
    _TEMPORAL_MARGIN: ClassVar[int] = 10

    # Executor node types whose activities enforce their own internal deadline,
    # so Temporal's start_to_close_timeout must include the margin.
    _EXECUTOR_TIMEOUT_MARGIN_TYPES: ClassVar[frozenset[str]] = frozenset(
        {
            NodeType.SCRIPT_PYTHON,
            NodeType.SCRIPT_BASH,
            NodeType.HTTP_REQUEST,
            NodeType.INTERNAL_ACTIVITY,
            NodeType.AAP_JOB_TEMPLATE,
            NodeType.AAP_WORKFLOW_JOB_TEMPLATE,
            NodeType.AGENTIC,
        }
    )

    # Mapping from node type to activity name.
    # Approval is NOT in this map — it needs custom args and routing logic.
    _EXECUTOR_ACTIVITY_MAP: ClassVar[dict[str, str]] = {
        NodeType.AAP_JOB_TEMPLATE: ActivityName.AAP_JOB_TEMPLATE,
        NodeType.AAP_WORKFLOW_JOB_TEMPLATE: ActivityName.AAP_WORKFLOW_JOB_TEMPLATE,
        NodeType.HTTP_REQUEST: ActivityName.HTTP_REQUEST,
        NodeType.INTERNAL_ACTIVITY: ActivityName.INTERNAL_ACTIVITY,
        NodeType.SCRIPT_PYTHON: ActivityName.SCRIPT_PYTHON,
        NodeType.SCRIPT_BASH: ActivityName.SCRIPT_BASH,
        NodeType.CONDITION: ActivityName.CONDITION,
        NodeType.SWITCH: ActivityName.SWITCH,
        NodeType.AGENTIC: ActivityName.AGENTIC,
    }

    async def _execute_executor_node(
        self,
        node: ActivityNode,
        node_type: str,
        resolved_parameters: dict[str, Any],
        outputs: dict[str, str] | None,
        timeout_seconds: int,
        extra_args: list[Any] | None = None,
    ) -> dict[str, Any]:
        """Execute an executor node via the activity map."""
        activity_name = self._EXECUTOR_ACTIVITY_MAP.get(node_type)
        if not activity_name:
            message = f"Unknown executor type: {node_type}"
            raise ApplicationError(message, type="ConfigError", non_retryable=True)
        args: list[Any] = [resolved_parameters, outputs]
        if extra_args:
            args.extend(extra_args)

        retry_policy = resolve_retry_policy(node, self._runtime_settings)
        # Temporal delivers cancellation to an activity only through its heartbeats,
        # and only when the schedule carries a heartbeat_timeout -- otherwise the
        # beats are dropped and cancelling the workflow leaves a long-running
        # activity (the agent run) executing until start_to_close_timeout. Only
        # internal activities heartbeat; giving the others a heartbeat timeout would
        # fail them spuriously. Ref: AAP-88614.
        heartbeat_timeout = (
            timedelta(seconds=INTERNAL_ACTIVITY_HEARTBEAT_TIMEOUT_SECONDS)
            if node_type == NodeType.INTERNAL_ACTIVITY
            else None
        )
        return cast(
            "dict[str, Any]",
            await workflow.execute_activity(
                activity_name,
                args=args,
                activity_id=loop_body_temporal_activity_id(node.id, self.loop_body_map, self.node_control_data),
                start_to_close_timeout=timedelta(seconds=timeout_seconds),
                heartbeat_timeout=heartbeat_timeout,
                retry_policy=retry_policy,
            ),
        )

    async def _execute_wait_node(
        self,
        node_id: str,
        resolved_parameters: dict[str, Any],
        outputs: dict[str, str] | None,
    ) -> dict[str, Any]:
        """Execute a wait node using async completion + durable timer pattern.

        1. Start the wait activity (validates config, raises async completion)
        2. Sleep via workflow.sleep() (durable timer, no worker resources)
        3. Complete the async activity via local activity
        """
        total_seconds = resolved_parameters.get("duration", 0)
        if isinstance(total_seconds, bool) or not isinstance(total_seconds, int) or total_seconds <= 0:
            msg = "Wait duration must be a positive integer (seconds)"
            raise ApplicationError(msg, type="ConfigError", non_retryable=True)

        temporal_activity_id = loop_body_temporal_activity_id(node_id, self.loop_body_map, self.node_control_data)

        # Step 1: Start wait activity (validates config + global max, calls raise_complete_async)
        wait_handle = workflow.start_activity(
            ActivityName.WAIT,
            args=[resolved_parameters, outputs],
            activity_id=temporal_activity_id,
            start_to_close_timeout=timedelta(seconds=total_seconds + self._TEMPORAL_MARGIN),
        )

        # Step 2: Durable sleep — survives restarts, no worker resources consumed
        workflow.logger.info(f"Wait node {node_id}: sleeping for {total_seconds}s")
        await workflow.sleep(timedelta(seconds=total_seconds))

        # Step 3: Preserve the legacy command when replaying old loop histories.
        # Its target may not exist, which the completion activity treats as a
        # successful no-op; the iteration-specific wait can still be pending.
        legacy_loop_wait = node_id in self.loop_body_map and not workflow.patched(
            LOOP_WAIT_COMPLETION_ACTIVITY_ID_PATCH
        )
        if legacy_loop_wait:
            await workflow.execute_local_activity(
                complete_wait,
                args=[workflow.info().workflow_id, workflow.info().run_id, node_id],
                start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
                activity_id=f"__internal__complete_wait_{node_id}",
            )

        # Complete the wait that was actually started. Use a distinct command
        # ID after the legacy call so replay can append this recovery operation.
        completion_activity_id = (
            f"__internal__recover_wait_{temporal_activity_id}"
            if legacy_loop_wait
            else f"__internal__complete_wait_{temporal_activity_id}"
        )
        await workflow.execute_local_activity(
            complete_wait,
            args=[workflow.info().workflow_id, workflow.info().run_id, temporal_activity_id],
            start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
            activity_id=completion_activity_id,
        )

        # Await the handle to get the activity result
        result = await wait_handle
        return result if isinstance(result, dict) else {"output": {"status": "completed"}}

    async def _execute_converge_node(  # noqa: C901
        self,
        node_id: str,
        resolved_parameters: dict[str, Any],
        outputs: dict[str, str] | None,
        graph: WorkflowGraph,
        timeout_seconds: int = DEFAULT_ACTIVITY_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """Execute a converge node.

        Args:
            node_id: Node ID
            resolved_parameters: Resolved configuration
            outputs: Output mapping configuration
            graph: Workflow graph
            timeout_seconds: Activity timeout in seconds (default: DEFAULT_ACTIVITY_TIMEOUT_SECONDS)

        Returns:
            Activity result with output and optional control data

        """
        predecessor_ids = graph.get_predecessors(node_id)

        if self.retry_context:
            node = graph.get_node(node_id)
            pending_failure = self._retry_converge_failure_reasons.get(node_id)
            if pending_failure and not is_converge_timeout_reason(pending_failure, node_id):
                await workflow.wait_condition(
                    lambda: (
                        self._retry_converge_gate_is_decided(node_id, resolved_parameters, graph)
                        or is_converge_timeout_reason(self._retry_converge_failure_reasons.get(node_id), node_id)
                    )
                )
                pending_failure = self._retry_converge_failure_reasons.get(node_id)
                if pending_failure and not is_converge_timeout_reason(pending_failure, node_id):
                    timeout_task = self._timeout_tasks.pop(node_id, None)
                    if timeout_task is not None:
                        timeout_task.cancel()
            # Defer the restore decision only until the gate is decided, not until
            # every predecessor is terminal. On the ANY / n-of-m path the gate fires
            # at n_required, and the remaining branches are not needed to decide it;
            # waiting for them hangs the gate when a slow branch never reaches a
            # terminal state. The converge timeout handler cannot rescue that wait
            # either — on the quorum path it resolves at n_required and returns
            # without recording a "timed out after" reason, so there is nothing to
            # break the wait. Gating on _retry_converge_gate_is_decided proceeds the
            # moment the gate is satisfiable (quorum met, or failure certain), which
            # matches the state the scheduler already used to dispatch this node.
            #
            # Proceeding before an unneeded branch is terminal does not revive the
            # stale-replay bug this guard originally addressed, because
            # _retry_converge_metadata_matches classifies each predecessor by what
            # the retry will actually do with it, not by waiting:
            #   - a branch that will rerun (live) is compared by its actual current
            #     state, which cannot equal the source's restored status, so the
            #     comparison falls through and the converge executes; and
            #   - a branch that will replay is compared by its predicted source
            #     state, and because the retry restores it to exactly that state,
            #     restoring the converge from it is correct rather than stale.
            # Either way the converge only restores when every branch's realised or
            # predicted state matches the source, so an unneeded pending branch
            # cannot produce a stale restore.
            await workflow.wait_condition(
                lambda: (
                    self._retry_converge_gate_is_decided(node_id, resolved_parameters, graph)
                    or is_converge_timeout_reason(self._retry_converge_failure_reasons.get(node_id), node_id)
                )
            )
            restored = await self._maybe_restore_retry_converge(node, resolved_parameters, graph)
            if restored is not None:
                return restored

        total_branches = len(predecessor_ids)
        retry_gate_metadata = {
            "strategy": str(resolved_parameters.get("strategy") or ConvergeStrategy.ALL.value),
            "n_required": resolved_parameters.get("n_required"),
            "total_branches": total_branches,
        }
        self.node_control_data[node_id] = {
            **self.node_control_data.get(node_id, {}),
            "retry_gate_metadata": retry_gate_metadata,
        }

        failure_reason = self._retry_converge_failure_reasons.pop(node_id, None)
        upstream_failure_id = self._retry_converge_upstream_failures.pop(node_id, None)
        if failure_reason is not None:
            if is_converge_timeout_reason(failure_reason, node_id):
                raise ApplicationError(failure_reason, type="RetryConvergeGateFailure", non_retryable=True)
            resolved_failure = self._retry_converge_gate_failure(
                node_id,
                resolved_parameters,
                graph,
                upstream_failure_id,
            )
            if resolved_failure is not None:
                raise ApplicationError(resolved_failure, type="RetryConvergeGateFailure", non_retryable=True)

        predecessor_results = {}
        for pred_id in predecessor_ids:
            if pred_id not in self.skipped_nodes and self.resolver.has_namespace(pred_id):
                predecessor_results[pred_id] = self.resolver.get_namespace(pred_id)

        # total_branches is injected at runtime (not part of the user-facing parameter schema)
        # so the converge activity can distinguish branch_count from completed_count.
        parameters_with_counts = {**resolved_parameters, "total_branches": total_branches}
        activity_id = loop_body_temporal_activity_id(node_id, self.loop_body_map, self.node_control_data)

        return cast(
            "dict[str, Any]",
            await workflow.execute_activity(
                ActivityName.CONVERGE,
                args=[parameters_with_counts, outputs, predecessor_results],
                activity_id=activity_id,
                start_to_close_timeout=timedelta(seconds=timeout_seconds),
            ),
        )

    @staticmethod
    def _loop_iteration_probe_entries(node_id: str, graph: WorkflowGraph) -> list[ActivityNode]:
        """Find the first executable nodes on this loop's iterate paths.

        Disabled nodes are bypassed by the scheduler without producing a
        Temporal activity record, so walk through those nodes only. This keeps
        retry probing lazy while still finding an occurrence that can prove the
        iteration ran.
        """
        pending = list(graph.get_next_activities_by_port(node_id, "iterate"))
        entries: list[ActivityNode] = []
        visited: set[str] = set()
        while pending:
            successor = pending.pop()
            if successor.id in visited:
                continue
            visited.add(successor.id)
            if getattr(successor.settings, "disabled", False):
                pending.extend(graph.get_next_activities(successor.id))
            else:
                entries.append(successor)
        return entries

    async def _replayed_loop_control(
        self,
        node_id: str,
        state: LoopState,
        graph: WorkflowGraph,
    ) -> dict[str, Any] | None:
        """Route a loop being replayed, or None to execute it as usual.

        The question during a replay is not "what did the loop decide" but "did
        the next iteration happen" — a fact the source run already recorded.
        Asking the database that, rather than re-deriving the decision, is what
        makes the replay correct under ``continue_on_failure``, where a failed body
        node does not mean the loop exited and so cannot be mapped back to a port.

        The loop remains synthetic through the selected failure iteration. The
        exact failed body occurrence switches its enclosing loops to live mode;
        loop-control scheduling before that node must not evaluate loop logic.

        Returns None when this loop is not being replayed, or when it has reached
        the retry point and must run for real from there on.
        """
        if not self._should_replay_loop(node_id) or node_id not in self._loop_bodies:
            return None

        iterate_entries = self._loop_iteration_probe_entries(node_id, graph)
        child_loop_entry_ids = sorted(successor.id for successor in iterate_entries if successor.type == NodeType.LOOP)
        iterate_entry_node_ids = sorted(
            successor.id for successor in iterate_entries if successor.type != NodeType.LOOP
        )
        current = state.current_index
        iteration_path = [*loop_index_chain(node_id, self.loop_body_map, self.node_control_data), current]
        loop_body_region = self._loop_bodies.get(node_id, set())

        # A selected body failure changes the hand-back point from after the loop
        # to its exact occurrence. The synthetic controller still routes into
        # that iteration; the selected body node performs the handoff.
        retry_points = {strip_iteration_suffix(p) for p in self.retry_context.get("eligible_point_ids", [])}
        selected_in_region = retry_points & loop_body_region
        if selected_in_region:
            failure_paths = [
                path
                for point in selected_in_region
                for path in getattr(self, "_retry_selected_failure_paths", {}).get(point, [])
                if len(path) >= len(iteration_path)
            ]
            if not failure_paths:
                # Without the selected occurrence's complete Temporal path,
                # running this loop could repeat completed side effects. Reject
                # the retry rather than guessing its iteration.
                msg = (
                    f"Cannot safely replay nested loop {node_id}: the source execution "
                    "does not record a complete iteration path for the selected failure"
                )
                raise ApplicationError(msg, type="RetryLoopPathMissing", non_retryable=True)
            target_prefix = min(path[: len(iteration_path)] for path in failure_paths)

            # Each nested controller is probed at its current next-body path. A
            # path after the selected occurrence would indicate inconsistent
            # source history; do not execute the loop expression to guess.
            if iteration_path > target_prefix:
                msg = (
                    f"Cannot safely replay loop {node_id}: reached iteration {iteration_path} "
                    f"after selected failure path {target_prefix}"
                )
                raise ApplicationError(msg, type="RetryLoopPathInconsistent", non_retryable=True)

        record_state = self._retry_loop_record_states.get(node_id, {})
        if not iterate_entry_node_ids and not child_loop_entry_ids:
            # An empty body, or one made entirely of disabled nodes, has no
            # per-node Temporal occurrence to query. The synced loop output
            # records how many iterations the source reached; fail closed if
            # that count was omitted by a custom output mapping.
            output_data = record_state.get("output_data") or {}
            source_iteration_count = output_data.get("iteration_count") if isinstance(output_data, dict) else None
            if not isinstance(source_iteration_count, int) or isinstance(source_iteration_count, bool):
                msg = f"Cannot safely replay loop {node_id}: no iteration entry or source iteration count is available"
                raise ApplicationError(msg, type="RetryLoopProbeUnavailable", non_retryable=True)
            reached = current < source_iteration_count
        else:
            reached = await workflow.execute_activity(
                ActivityName.RETRY_LOOP_ITERATION_PROBE,
                args=[
                    self.retry_context.get("retry_from_execution_id"),
                    iterate_entry_node_ids,
                    child_loop_entry_ids,
                    iteration_path,
                ],
                activity_id=join_loop_iteration_id(f"__internal__probe_retry_loop_{node_id}", iteration_path),
                start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
            )
        next_port = "iterate" if reached else "complete"
        next_index = current + 1 if reached else current

        # Remember which iteration this loop is replaying, so each body node's own
        # replay can ask for the row for *this* iteration rather than the first.
        self._active_loop_iteration[node_id] = current

        workflow.logger.info(
            "Replayed loop iteration routing",
            extra={
                "loop_id": node_id,
                "current_index": current,
                "iteration_path": iteration_path,
                "reached_in_source": reached,
                "next_port": next_port,
            },
        )
        replay_output = (
            {"iteration_count": current, "iteration_results": None}
            if reached
            else record_state.get("output_data") or {"iteration_count": current, "iteration_results": {}}
        )
        return {
            "output": replay_output,
            "control": {
                "next_port": next_port,
                "next_index": next_index,
                "current_index": current,
            },
        }

    async def _execute_loop_node(
        self,
        node_id: str,
        node: ActivityNode,
        resolved_parameters: dict[str, Any],
        timeout_seconds: int = DEFAULT_ACTIVITY_TIMEOUT_SECONDS,
        *,
        graph: WorkflowGraph | None = None,
    ) -> dict[str, Any]:
        """Execute a loop node.

        Args:
            node_id: Node ID
            node: Activity node
            resolved_parameters: Resolved configuration
            timeout_seconds: Activity timeout in seconds (default: DEFAULT_ACTIVITY_TIMEOUT_SECONDS)
            graph: Workflow graph, required when replaying a loop

        Returns:
            Activity result with output and control data

        """
        loop_type = resolved_parameters.get("type", LoopType.FOR_EACH)

        # Get or initialize loop state
        if node_id not in self.loop_state:
            # Use resolved_parameters for most fields, but keep raw condition template
            # from node.parameters so it can be re-evaluated each iteration.
            loop_init_parameters = {**resolved_parameters, "condition": node.parameters.get("condition")}
            self.loop_state[node_id] = self._create_loop_state_for_type(loop_type, node, loop_init_parameters)

        # Initialize iteration results if not exists
        if node_id not in self.loop_iteration_results:
            self.loop_iteration_results[node_id] = {}

        state = self.loop_state[node_id]

        # A replayed loop never evaluates its expression or condition. Its cached
        # resolved source input initializes state; source body occurrences decide
        # whether another synthetic iteration exists.
        replayed = await self._replay_loop_if_needed(node_id, state, graph)
        if replayed is not None:
            control_data = replayed.get("control", {})
            if control_data:
                state.current_index = control_data.get("next_index", state.current_index)
            return replayed

        condition_result = self._evaluate_do_while_condition(node_id, state)

        # Pass current state to activity
        loop_parameters: dict[str, Any] = {
            "type": loop_type,
            "current_index": state.current_index,
        }

        max_iter = resolve_max_iterations(node, self._runtime_settings)

        if isinstance(state, ForEachLoopState):
            loop_parameters["items"] = state.items
            condition_result = True
        elif isinstance(state, DoWhileLoopState):
            loop_parameters["condition_result"] = condition_result

        if condition_result is True and state.current_index >= max_iter:
            msg = f"Loop {node_id} exceeded max_iterations ({max_iter})"
            raise ApplicationError(msg, type="MaxIterationsError", non_retryable=True)

        loop_activity_id = loop_control_activity_id(
            node_id, state.current_index, self.loop_body_map, self.node_control_data
        )
        self.activity_input_history.setdefault(loop_activity_id, []).append(copy.deepcopy(loop_parameters))

        loop_result = cast(
            "dict[str, Any]",
            await workflow.execute_activity(
                ActivityName.LOOP,
                args=[loop_parameters, node.outputs, self.loop_iteration_results[node_id]],
                activity_id=loop_activity_id,
                start_to_close_timeout=timedelta(seconds=timeout_seconds),
            ),
        )
        loop_output = loop_result.get("output", loop_result)
        if isinstance(loop_output, dict):
            self.activity_output_history.setdefault(loop_activity_id, []).append(
                copy.deepcopy({**loop_output, "status": "completed"})
            )

        # Update loop state from control data for next iteration
        control_data = loop_result.get("control", {})
        if control_data:
            state.current_index = control_data.get("next_index", 0)

        return loop_result

    async def _replay_loop_if_needed(
        self,
        node_id: str,
        state: LoopState,
        graph: WorkflowGraph | None,
    ) -> dict[str, Any] | None:
        """Get one synthetic loop transition, or None when the loop is live."""
        if not self._should_replay_loop(node_id):
            return None
        if graph is None:
            msg = f"Cannot safely replay loop {node_id}: workflow graph is unavailable"
            raise ApplicationError(msg, type="RetryLoopGraphUnavailable", non_retryable=True)
        replayed = await self._replayed_loop_control(node_id, state, graph)
        if replayed is None:
            msg = f"Cannot safely replay loop {node_id}: no source iteration decision is available"
            raise ApplicationError(msg, type="RetryLoopProbeUnavailable", non_retryable=True)
        return replayed

    def _evaluate_do_while_condition(self, node_id: str, state: LoopState) -> bool | None:
        """Evaluate a live do-while loop condition after its first body pass."""
        if not isinstance(state, DoWhileLoopState) or state.current_index == 0:
            return None
        self.resolver.set_context(loop_node_id=node_id)
        if not state.condition:
            msg = f"Loop {node_id} (do_while) has no condition defined"
            raise ValueError(msg)
        try:
            namespace = self.resolver.get_complete_namespace()
            condition_result = safe_eval_with_namespace(state.condition, namespace)
            workflow.logger.info(f"Loop {node_id} condition evaluated: {state.condition} = {condition_result}")
            return condition_result
        finally:
            self.resolver.set_context(loop_node_id=None)

    def _refresh_nested_loop_inputs_at_retry(self, node: ActivityNode, graph: WorkflowGraph) -> None:
        """Resolve nested loop inputs for the exact outer iteration being resumed.

        The activity-sync model keeps one visible row per loop node, so a nested
        loop's stored input is from its last outer-loop invocation. Replay must not
        evaluate loop expressions while probing earlier occurrences. Once the
        selected body occurrence is reached, rebuild each nested ``for_each``
        input from its restored parent ``loop.item`` so the live retry uses the
        items for this outer iteration instead of the last one recorded.
        """
        loop_chain = self._loop_ancestor_chain(node.id)
        for depth, loop_id in enumerate(loop_chain):
            self._setup_loop_namespace(loop_id)
            if depth == 0:
                # A root loop has one invocation, so its restored input is valid
                # for every occurrence in that loop.
                continue

            loop_node = graph.get_node(loop_id)
            state = self.loop_state.get(loop_id)
            if loop_node is None or state is None:
                continue

            resolved_parameters = self._resolve_node_parameters(loop_node)
            self.node_inputs[loop_id] = copy.deepcopy(resolved_parameters)
            if isinstance(state, ForEachLoopState):
                items = _parse_items(resolved_parameters.get("items", []))
                self._validate_foreach_items(loop_node, items)
                active_index = self.node_control_data.get(loop_id, {}).get("current_index", 0)
                if active_index >= len(items):
                    msg = (
                        f"Cannot safely retry {node.id}: nested loop {loop_id} has no item "
                        f"at source iteration {active_index}"
                    )
                    raise ApplicationError(msg, type="RetryLoopInputPathMismatch", non_retryable=True)
                state.items = items
            elif isinstance(state, DoWhileLoopState):
                state.condition = loop_node.parameters.get("condition")
                state.max_iterations = resolved_parameters.get("max_iterations")

            # Make this loop's current item available when the next nested loop
            # input is resolved, and when the selected body node resolves inputs.
            self._setup_loop_namespace(loop_id)

    async def _prepare_retry_node(
        self,
        node: ActivityNode,
        graph: WorkflowGraph,
    ) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        """Return cached loop inputs or a restored node result, if applicable."""
        if node.type == NodeType.LOOP and self._should_replay_loop(node.id):
            loop_record = await self._restore_retry_loop_record(node.id)
            return loop_record["input_data"], None
        return None, await self._maybe_restore_retry_output(node, graph)

    def _create_loop_state_for_type(
        self,
        loop_type: str,
        node: ActivityNode,
        loop_parameters: dict[str, Any] | None = None,
    ) -> LoopState:
        """Create appropriate loop state object for the given type.

        All loop parameters are read from loop_parameters for consistency.
        Callers are responsible for ensuring condition contains the raw
        template (not resolved value) when re-evaluation is needed.
        """
        if loop_parameters is None:
            loop_parameters = node.parameters

        if loop_type == LoopType.FOR_EACH:
            items = _parse_items(loop_parameters.get("items", []))
            # Fail fast with an actionable message before ForEachLoopState's own
            # (opaque) list validation, so a forEach whose items expression resolved
            # to None or a non-list surfaces a clean, self-explanatory failure
            # instead of a bare Pydantic ValidationError.
            self._validate_foreach_items(node, items)
            return ForEachLoopState(items=items)

        condition = loop_parameters.get("condition")
        max_iterations = loop_parameters.get("max_iterations")
        return DoWhileLoopState(condition=condition, max_iterations=max_iterations)

    @staticmethod
    def _validate_foreach_items(node: ActivityNode, items: Any) -> None:  # noqa: ANN401
        """Validate a forEach loop's resolved ``items`` before iterating.

        Args:
            node: The loop node being executed.
            items: The resolved ``items`` value for the forEach loop.

        Raises:
            ApplicationError: If ``items`` resolved to ``None`` or a non-list value.
                Always non-retryable — retrying will not change the resolved value; fix the
                expression or the data it references.

        """
        if isinstance(items, list):
            return

        items_expression = node.parameters.get("items") or ""
        if items is None:
            msg = (
                f"forEach loop items expression {items_expression!r} resolved to None. "
                "Ensure the referenced trigger field or step output exists and resolves "
                "to a list (empty lists are allowed). "
                "Check the trigger payload or the output of the upstream step the expression references."
            )
        else:
            max_repr = 300
            raw = repr(items)
            truncated = raw[:max_repr] + "…" if len(raw) > max_repr else raw
            msg = (
                f"forEach loop items expression {items_expression!r} must resolve to a list, "
                f"got {type(items).__name__}: {truncated}"
            )
        raise ApplicationError(msg, type="ForEachItemsError", non_retryable=True)

    async def _execute_node(
        self,
        node: ActivityNode,
        graph: WorkflowGraph,
    ) -> dict[str, Any]:
        """Execute a single node: resolve parameters, dispatch, process result.

        Args:
            node: ActivityNode to execute
            graph: Workflow graph

        Returns:
            Node execution result (output portion only, already mapped by activity)

        """
        # Pre-resolved outputs: skip execution and use mocked output
        if node.id in self.pre_resolved_outputs:
            return self._process_supplied_result(node, self.pre_resolved_outputs[node.id])

        node_id = node.id
        node_type = node.type
        if self.retry_context and self._enter_live_retry_mode_at_selected_node(node):
            self._refresh_nested_loop_inputs_at_retry(node, graph)

        # Retry-from-failure: a node that completed upstream of the failure
        # point is skipped and its stored output injected. Checked after
        # pre_resolved_outputs so an explicit mock still wins.
        retry_loop_inputs, restored = await self._prepare_retry_node(node, graph)
        if restored is not None:
            return self._process_supplied_result(node, restored)

        # Refresh workflow_context.now and workflow_context.today so each node
        # sees the current wall-clock time, not the execution start time.
        # Uses workflow.now() which is Temporal-safe (deterministic on replay).
        if self.resolver.has_namespace("workflow_context"):
            wf_ctx = self.resolver.get_namespace("workflow_context")
            if isinstance(wf_ctx, dict):
                current_time = workflow.now()
                wf_ctx["now"] = current_time.isoformat()
                wf_ctx["today"] = current_time.strftime("%Y-%m-%d")

        # Special handling for condition nodes (Tier 2)
        if retry_loop_inputs is not None:
            # The source loop row contains the already-resolved loop inputs. Using
            # them avoids re-evaluating for_each expressions while traversal is
            # still synthetic.
            resolved_parameters = retry_loop_inputs
        elif node_type == NodeType.CONDITION:
            # Set loop context if this node is inside a loop body
            self.resolver.set_context(loop_node_id=self.loop_body_map.get(node_id))

            resolved_parameters = {
                "condition": node.parameters.get("condition"),  # Raw template (preserved)
                "namespace": self.resolver.get_complete_namespace(),  # Complete namespace
            }
        elif node_type == NodeType.SWITCH:
            self.resolver.set_context(loop_node_id=self.loop_body_map.get(node_id))

            resolved_parameters = {
                "cases": node.parameters.get("cases", []),
                "default_port": node.parameters.get("default_port", "default"),
                "namespace": self.resolver.get_complete_namespace(),
            }
        else:
            # For all other nodes: standard resolution (Tier 1)
            resolved_parameters = self._resolve_node_parameters(node)

        # Applied for every node type, not just the standard-resolution branch.
        # condition and switch build their parameters from raw templates, and the
        # control plane accepts an override on any failed node, so restricting
        # this to the else branch dropped a validated override with no warning.
        if self.retry_context:
            self._apply_input_overrides(node, resolved_parameters)

        timeout_seconds = resolve_timeout(node, self._runtime_settings)
        self._record_input_history(node, resolved_parameters)

        result = await self._dispatch_node(node, resolved_parameters, graph, timeout_seconds)
        return self._process_node_result(node, result)

    def _resolve_node_parameters(self, node: ActivityNode) -> dict[str, Any]:
        """Resolve template expressions in a node's parameters.

        Uses two-tier approach:
        - Tier 1 (template substitution): All fields except 'condition'
        - Tier 2 (context-aware): 'condition' field preserved for runtime evaluation

        For condition and loop nodes, the 'condition' field is kept as a raw template
        so it can be evaluated with namespace context at execution time.
        """
        self.resolver.set_context(loop_node_id=self.loop_body_map.get(node.id))

        # For nodes with 'condition' field: preserve it, resolve other fields (Tier 1)
        if node.type in (NodeType.CONDITION, NodeType.LOOP) and "condition" in node.parameters:
            return {
                key: value if key == "condition" else self.resolver.resolve_value(value)
                for key, value in node.parameters.items()
            }

        # For all other nodes: resolve everything (Tier 1)
        return self.resolver.resolve_dict(node.parameters)

    async def _resolve_and_inject_credentials(
        self,
        node: ActivityNode,
        resolved_parameters: dict[str, Any],
    ) -> None:
        """Resolve and inject Syntara credentials for a task node.

        If the node's parameters has a credential_id, calls the credential resolution
        activity to decrypt and inject resolved credentials into the parameters.
        """
        credential_id = resolved_parameters.get("credential_id")
        if not credential_id:
            return

        credential_map = {node.id: credential_id}
        resolved_creds = await workflow.execute_activity(
            resolve_workflow_credentials,
            args=[credential_map, self._project_id],
            activity_id=f"__internal__resolve_credentials_{node.id}",
            start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
        )

        if node.id in resolved_creds:
            cred_data = resolved_creds[node.id]
            resolved_parameters["_resolved_credentials"] = cred_data
            for val in cred_data.get("_secret_values", []):
                if isinstance(val, str):
                    self._secret_values.add(val)

    _AAP_NODE_TYPES: ClassVar[frozenset[str]] = frozenset(
        {NodeType.AAP_JOB_TEMPLATE, NodeType.AAP_WORKFLOW_JOB_TEMPLATE}
    )

    _REFERENCE_BEARING_NODE_TYPES: ClassVar[frozenset[str]] = frozenset(
        {NodeType.AAP_JOB_TEMPLATE, NodeType.AAP_WORKFLOW_JOB_TEMPLATE, NodeType.AGENTIC}
    )

    async def _validate_node_references(
        self,
        node: ActivityNode,
        resolved_parameters: dict[str, Any],
    ) -> None:
        """Validate integration/model/tool references before dispatch."""
        if node.type not in self._REFERENCE_BEARING_NODE_TYPES:
            return
        ref_keys = (
            "integration_id",
            "integration_connections",
            "llm_model_id",
            "tool_selections",
            "tool_selection_strategy",
        )
        reference_ids = {k: resolved_parameters[k] for k in ref_keys if k in resolved_parameters}
        if not reference_ids:
            return
        await workflow.execute_activity(
            validate_node_references,
            args=[node.type, node.id, reference_ids, self._project_id],
            activity_id=f"__internal__validate_refs_{node.id}",
            start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
        )

    async def _resolve_and_inject_integration(
        self,
        node: ActivityNode,
        resolved_parameters: dict[str, Any],
    ) -> None:
        """Resolve and inject integration connection settings for AAP nodes.

        If the node has an integration_id, calls the integration resolution
        activity to fetch the integration's URL and SSL settings and injects
        them into the parameters so execution uses the same connection as the UI.
        """
        if node.type not in self._AAP_NODE_TYPES:
            return

        integration_id = resolved_parameters.get("integration_id")
        if not integration_id:
            return

        resolved_integration = await workflow.execute_activity(
            resolve_workflow_integration,
            args=[integration_id],
            activity_id=f"__internal__resolve_integration_{node.id}",
            start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
        )

        resolved_parameters["_resolved_integration"] = resolved_integration

    @staticmethod
    def _scrub_activity_credentials(resolved_parameters: dict[str, Any]) -> None:
        """Remove resolved credentials and integration data from parameters after execution."""
        resolved_parameters.pop("_resolved_credentials", None)
        resolved_parameters.pop("_resolved_integration", None)
        scrubbed = scrub_credentials(resolved_parameters)
        resolved_parameters.clear()
        resolved_parameters.update(scrubbed)

    async def _dispatch_node(
        self,
        node: ActivityNode,
        resolved_parameters: dict[str, Any],
        graph: WorkflowGraph,
        timeout_seconds: int,
    ) -> dict[str, Any]:
        """Dispatch a node to the appropriate execution handler.

        Validates references, resolves credentials, and scrubs them after execution.
        """
        await self._validate_node_references(node, resolved_parameters)
        await self._resolve_and_inject_credentials(node, resolved_parameters)
        await self._resolve_and_inject_integration(node, resolved_parameters)

        try:
            if (
                workflow.patched(AGENT_PROMPT_CREDENTIAL_SCRUB_PATCH)
                and node.type == NodeType.AGENTIC
                and "prompt" in resolved_parameters
            ):
                resolved_parameters["prompt"] = self._scrub_data({"prompt": resolved_parameters["prompt"]})["prompt"]
            return await self._dispatch_node_to_executor(node, resolved_parameters, graph, timeout_seconds)
        finally:
            self._scrub_activity_credentials(resolved_parameters)

    async def _dispatch_executor_activity(
        self,
        node: ActivityNode,
        resolved_parameters: dict[str, Any],
        timeout_seconds: int,
    ) -> dict[str, Any]:
        """Run a node backed by an executor activity (control plane or Execution Plane)."""
        node_id = node.id
        node_type = node.type
        extra_args: list[Any] | None = None
        if node_type in _EXECUTION_PLANE_SUPPORTED_NODE_TYPES:
            extra_args = [self.execution_id, node_id]
        elif node_type in self._AAP_NODE_TYPES:
            extra_args = [self.execution_id, self._created_by_user_id]
        elif node_type == NodeType.AGENTIC:
            extra_args = [self.execution_id, self.request_id, self._project_id, self._created_by_user_id]
        # Inject the operational timeout BEFORE adding the Temporal margin so
        # activities use the operator-configured deadline, not the Temporal ceiling.
        parameters_with_timeout = {**resolved_parameters, ENGINE_TIMEOUT_SECONDS_KEY: timeout_seconds}
        if node_type in _EXECUTION_PLANE_SUPPORTED_NODE_TYPES:
            parameters_with_timeout[ENGINE_MAX_OUTPUT_BYTES_KEY] = resolve_max_output_bytes(
                node, self._runtime_settings
            )
        temporal_timeout = (
            timeout_seconds + self._TEMPORAL_MARGIN
            if node_type in self._EXECUTOR_TIMEOUT_MARGIN_TYPES
            else timeout_seconds
        )
        return await self._execute_executor_node(
            node,
            node_type,
            parameters_with_timeout,
            node.outputs,
            timeout_seconds=temporal_timeout,
            extra_args=extra_args,
        )

    async def _dispatch_node_to_executor(  # noqa: PLR0911
        self,
        node: ActivityNode,
        resolved_parameters: dict[str, Any],
        graph: WorkflowGraph,
        timeout_seconds: int,
    ) -> dict[str, Any]:
        """Route node to the appropriate execution handler."""
        node_id = node.id
        node_type = node.type

        if node_type in self._EXECUTOR_ACTIVITY_MAP:
            return await self._dispatch_executor_activity(node, resolved_parameters, timeout_seconds)
        if node_type == NodeType.APPROVAL:
            return await self._execute_approval_node(node, graph, resolved_parameters)
        if node_type == NodeType.FORM_PROMPT:
            return await self._execute_form_prompt_node(node, graph, resolved_parameters)
        if node_type == NodeType.WAIT:
            return await self._execute_wait_node(node_id, resolved_parameters, node.outputs)
        if node_type == NodeType.CONVERGE:
            return await self._execute_converge_node(
                node_id, resolved_parameters, node.outputs, graph, timeout_seconds=timeout_seconds
            )
        if node_type == NodeType.LOOP:
            return await self._execute_loop_node(
                node_id, node, resolved_parameters, timeout_seconds=timeout_seconds, graph=graph
            )

        if node_type == NodeType.SUB_WORKFLOW:
            return await self._execute_sub_workflow_node(node, resolved_parameters, timeout_seconds)

        message = f"Unknown executor type: {node_type}"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)

    def _validate_workflow_definition(self, workflow_definition: dict[str, Any]) -> None:
        """Validate node types and schema version before graph execution."""
        schema_version = workflow_definition.get("schema_version")
        if schema_version not in _SUPPORTED_SCHEMA_VERSIONS:
            message = (
                f"Unsupported schema_version: {schema_version}. "
                "Only V2 workflows (schema_version=2.0.0 or 2.1.0) are supported."
            )
            raise ApplicationError(message, type="ConfigError", non_retryable=True)

        for node in workflow_definition.get("nodes", []):
            node_type = node.get("type")
            if node_type == "script":
                message = (
                    f"Unsupported node type '{node_type}' in workflow definition. "
                    "Use 'script_python' or 'script_bash' instead."
                )
                raise ApplicationError(message, type="ConfigError", non_retryable=True)
            if schema_version == "2.0.0" and node_type in _SPLIT_SCRIPT_NODE_TYPE_NAMES:
                message = f"Node type '{node_type}' requires schema_version=2.1.0; current schema_version=2.0.0."
                raise ApplicationError(message, type="ConfigError", non_retryable=True)

        if not _use_full_workflow_definition_validation():
            return
        try:
            WorkflowDefinition.model_validate(workflow_definition)
        except ValidationError as error:
            details = []
            for issue in error.errors():
                location = ".".join(str(part) for part in issue["loc"]) or "definition"
                details.append(f"{location}: {issue['msg']}")
            message = "Invalid workflow definition: " + "; ".join(details)
            raise ApplicationError(message, type="ConfigError", non_retryable=True) from None

    def _process_supplied_result(self, node: ActivityNode, result: dict[str, Any]) -> dict[str, Any]:
        """Bypass dispatch for a supplied result; normal completion publishes it.

        Shared by single-step mocks and retry restoration. Do not publish a
        namespace here: successors must observe completion in the scheduler.
        """
        # Only when nothing has recorded an input yet. A retry-restored node
        # publishes its source run's stored input before reaching here, and
        # overwriting it with the marker would blank the input that
        # get_activity_input serves to drill-down. Single-step mocks reach this
        # with no recorded input, so the marker still marks them.
        self.node_inputs.setdefault(node.id, {PRE_RESOLVED_MARKER: True})
        if node.type == NodeType.LOOP and node.id not in self.loop_state:
            loop_type = node.parameters.get("type", LoopType.FOR_EACH)
            self.loop_state[node.id] = self._create_loop_state_for_type(loop_type, node)
            self.loop_iteration_results.setdefault(node.id, {})
        return self._process_node_result(node, result)

    async def _execute_sub_workflow_node(
        self,
        node: ActivityNode,
        resolved_parameters: dict[str, Any],
        timeout_seconds: int | None = None,
    ) -> dict[str, Any]:
        """Execute a sub-workflow node via Reference Mode.

        Calls the setup activity to resolve and prepare the child execution,
        then starts the child OrchestratorWorkflow via execute_child_workflow.
        """
        setup_result = await self._prepare_sub_workflow_setup(node, resolved_parameters)
        child_workflow_options = self._build_sub_workflow_child_options(setup_result, timeout_seconds)

        try:
            child_result: object = await workflow.execute_child_workflow(
                "orchestrator_workflow",
                args=[
                    setup_result["workflow_definition"],
                    setup_result["execution_id"],
                    setup_result["trigger_node_id"],
                    setup_result["input_data"],
                    False,
                    None,
                    None,
                    None,
                    setup_result["workflow_metadata"],
                ],
                **child_workflow_options,
            )
        except ChildWorkflowError as exc:
            raise self._child_start_error(setup_result, exc) from exc

        child_status = self._get_child_workflow_status(child_result)
        declared_outputs = child_result.get("declared_outputs") if isinstance(child_result, dict) else None
        output = self._build_sub_workflow_output(setup_result, child_status, declared_outputs)
        if not self._child_workflow_succeeded(child_status):
            raise self._child_result_error(child_result, child_status, output)
        return {"output": output}

    async def _prepare_sub_workflow_setup(
        self,
        node: ActivityNode,
        resolved_parameters: dict[str, Any],
    ) -> dict[str, Any]:
        # Attach a value-scrubbed copy of the invocation input for the node's
        # display/persistence summary, computed here where the run's accumulated
        # secret values (self._secret_values) are available, and carried to the
        # setup activity and on to the sync processor as a reserved key in the
        # params dict (arg count unchanged). Gated by a patch so in-flight
        # executions replay with their original activity args. The copy is already
        # scrubbed, so no raw secret enters activity args or history; the child's
        # actual invocation input (setup_result["input_data"]) is unaffected.
        if workflow.patched(_SUBWORKFLOW_SANITIZED_IO_PATCH):
            sanitized_input_mapping = self._scrub_data(dict(resolved_parameters.get("input_mapping") or {}))
            resolved_parameters = {**resolved_parameters, SANITIZED_INPUT_MAPPING_KEY: sanitized_input_mapping}
        # Iteration-aware invocation identity: the canvas node id plus one
        # _iter_{n} suffix per enclosing loop, so a sub_workflow node inside a
        # for_each derives a distinct child per iteration; outside a loop it is
        # exactly node.id. The whole scheduling change is gated behind a
        # dedicated patch so existing in-flight executions replay with their
        # original (pre-change) activity id and args.
        if workflow.patched(_SUBWORKFLOW_ITERATION_IDS_PATCH):
            invocation_node_id = join_loop_iteration_id(
                node.id, loop_index_chain(node.id, self.loop_body_map, self.node_control_data)
            )
            setup_args: list[Any] = [
                resolved_parameters,
                self.execution_id,
                node.id,
                self._created_by_user_id,
                self._sub_workflow_depth,
                invocation_node_id,
            ]
            setup_activity_id = f"__internal__setup_sub_workflow_{invocation_node_id}"
        else:
            setup_args = [
                resolved_parameters,
                self.execution_id,
                node.id,
                self._created_by_user_id,
                self._sub_workflow_depth,
            ]
            setup_activity_id = f"__internal__setup_sub_workflow_{node.id}"

        setup_result: dict[str, Any] = cast(
            "dict[str, Any]",
            await workflow.execute_activity(
                ActivityName.SUB_WORKFLOW,
                args=setup_args,
                activity_id=setup_activity_id,
                start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
                retry_policy=RetryPolicy(maximum_attempts=3),
            ),
        )
        return setup_result

    @staticmethod
    def _build_sub_workflow_child_options(setup_result: dict[str, Any], timeout_seconds: int | None) -> dict[str, Any]:
        child_workflow_options: dict[str, Any] = {
            "id": setup_result["temporal_workflow_id"],
            "task_queue": setup_result["task_queue"],
            "parent_close_policy": ParentClosePolicy.REQUEST_CANCEL,
        }
        if timeout_seconds is not None:
            # Preserve the child-start command for histories that recorded the
            # original timeout patch, while disabling node-level timeouts for
            # newly started histories. Both markers stay in Temporal replay order.
            legacy_timeout_enabled = workflow.patched(_SUBWORKFLOW_EXECUTION_TIMEOUT_PATCH)
            timeout_removal_enabled = workflow.patched(_SUBWORKFLOW_EXECUTION_TIMEOUT_REMOVED_PATCH)
            if legacy_timeout_enabled and not timeout_removal_enabled:
                child_workflow_options["execution_timeout"] = timedelta(seconds=timeout_seconds)
        return child_workflow_options

    @staticmethod
    def _get_child_workflow_status(child_result: object) -> str | None:
        if not isinstance(child_result, dict):
            return None
        valid_child_statuses = {"completed", "completed_with_errors", "failed", "cancelled"}
        raw_status = child_result.get("status")
        return raw_status if isinstance(raw_status, str) and raw_status in valid_child_statuses else None

    @staticmethod
    def _child_workflow_succeeded(child_status: str | None) -> bool:
        # A ``completed_with_errors`` child has finished (its own continue_on_failure
        # nodes absorbed their failures), so the parent step succeeds. Gated behind a
        # Temporal patch so in-flight executions keep the pre-patch raise on replay.
        if workflow.patched(_SUBWORKFLOW_COMPLETED_WITH_ERRORS_PATCH):
            return child_status in {"completed", "completed_with_errors"}
        return child_status == "completed"

    @staticmethod
    def _child_start_error(setup_result: dict[str, Any], exc: ChildWorkflowError) -> ApplicationError:
        err_status, reason = OrchestratorWorkflow._classify_child_workflow_failure(exc)
        output = OrchestratorWorkflow._build_sub_workflow_output(setup_result, err_status)
        msg = f"Sub-workflow {reason}"
        # Surface the child's own failure detail so the parent step error is not a
        # bare "Sub-workflow failed" (acceptance criteria require the child's error
        # to reach the parent record). Only for non-cancel outcomes. This is the
        # child's already-handled error string, mirroring how _child_result_error
        # surfaces the result-dict failure detail -- no additional raw data is added.
        if err_status != "cancelled":
            cause = exc.cause
            detail = (getattr(cause, "message", None) or (str(cause) if cause is not None else "")).strip()
            if detail:
                msg = f"{msg} — {detail}"
        # A cancelled child is a cancelled *step* (shown cancelled, not retried,
        # continue_on_failure still applies) that must not cancel the whole parent
        # run; _handle_node_failure routes SubWorkflowCancelledError accordingly.
        error_type = "SubWorkflowCancelledError" if err_status == "cancelled" else "SubWorkflowFailedError"
        return ApplicationError(msg, {"output": output}, type=error_type, non_retryable=True)

    @staticmethod
    def _child_result_error(
        child_result: object,
        child_status: str | None,
        output: dict[str, Any],
    ) -> ApplicationError:
        status_detail = child_status or "returned unexpected status"
        msg = f"Sub-workflow {status_detail}"
        if child_status == "failed" and isinstance(child_result, dict):
            # Surface one failing child step + message. ``failed_activities`` is a
            # dict keyed by node id; its order is not guaranteed to be chronological,
            # so this reports "a" failing step, not "the first" one.
            failed_activities = child_result.get("failed_activities")
            if isinstance(failed_activities, dict) and failed_activities:
                step_id, step_error = next(iter(failed_activities.items()))
                detail = f"child step '{step_id}' failed: {step_error}"
                msg = f"{msg} — {detail}"
        # A child that returns status "cancelled" is a cancelled *step*, same as a
        # Temporal-cancelled child (see the ChildWorkflowError path); surface it as
        # cancelled, not failed, so it is not stored FAILED.
        error_type = "SubWorkflowCancelledError" if child_status == "cancelled" else "SubWorkflowFailedError"
        return ApplicationError(msg, {"output": output}, type=error_type, non_retryable=True)

    @staticmethod
    def _classify_child_workflow_failure(exc: ChildWorkflowError) -> tuple[str, str]:
        """Map a ChildWorkflowError cause to ``(child_status, reason)``."""
        cause = exc.cause
        if isinstance(cause, TemporalCancelledError):
            return "cancelled", "cancelled"
        if isinstance(cause, TemporalTimeoutError):
            return "failed", "timed out"
        if isinstance(cause, TerminatedError):
            return "failed", "terminated"
        return "failed", "failed"

    @staticmethod
    def _build_sub_workflow_output(
        setup_result: dict[str, Any], child_status: str | None, outputs: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """Build the public Sub-workflow result from child metadata and outputs."""
        return {
            "child_execution_id": setup_result["execution_id"],
            "child_workflow_id": setup_result.get("child_workflow_id"),
            "child_workflow_name": setup_result.get("child_workflow_name"),
            "child_workflow_version": setup_result.get("child_workflow_version"),
            "child_status": child_status,
            "outputs": outputs,
        }

    def _process_node_result(self, node: ActivityNode, result: dict[str, Any]) -> dict[str, Any]:
        """Extract control data and output from an activity result."""
        control_data = result.get("control")
        if control_data:
            self.node_control_data[node.id] = control_data
            self._record_occurrence_aliases(node.id, control=control_data)

        output_data = result.get("output", result)

        if isinstance(output_data, dict) and output_data.get("status") == "failed":
            workflow.logger.warning(
                f"Node {node.id} returned status=failed without raising — activity should raise ApplicationError",
                extra={"node_type": node.type},
            )

        workflow.logger.info(
            f"Node {node.id} executed",
            extra={
                "node_type": node.type,
                "has_output_mapping": node.outputs is not None,
                "output_data_keys": list(output_data.keys()) if isinstance(output_data, dict) else "not-a-dict",
            },
        )

        return cast("dict[str, Any]", output_data)

    def _scrub_data(self, data: dict[str, Any]) -> dict[str, Any]:
        """Scrub credential keys and secret values from activity data.

        Applies both key-name scrubbing (replaces known credential keys)
        and value-based scrubbing (replaces decrypted secret strings).
        """
        scrubbed = scrub_credentials(data)
        secret_values = getattr(self, "_secret_values", None)
        if secret_values:
            scrubbed = scrub_credential_values(scrubbed, secret_values)
        return cast("dict[str, Any]", scrubbed)

    def _activity_history_value(
        self,
        history: dict[str, list[dict[str, Any]]],
        activity_id: str,
        iteration: int | None,
    ) -> dict[str, Any] | None:
        """Return an iteration-specific value, or the latest value for a key."""
        values = history.get(activity_id, [])
        if iteration is None:
            return values[-1] if values else None
        if 0 <= iteration < len(values):
            return values[iteration]
        return None

    @workflow.query
    def get_activity_input(self, activity_id: str, iteration: int | None = None) -> dict[str, Any] | None:
        """Query to get input data for a specific activity.

        This is consumed by ActivitySyncService to sync activity data to the database.

        Args:
            activity_id: Node ID to get input for
            iteration: Optional zero-based loop iteration to retrieve

        Returns:
            Activity input data or None if not found

        """
        data = self._activity_history_value(getattr(self, "activity_input_history", {}), activity_id, iteration)
        if data is None and iteration is None:
            data = self.node_inputs.get(activity_id)
        if data is None:
            return None
        return self._scrub_data(data)

    @workflow.query
    def get_activity_output(self, activity_id: str, iteration: int | None = None) -> dict[str, Any] | None:
        """Query to get output data for a specific activity.

        This is consumed by ActivitySyncService to sync activity data to the database.

        Args:
            activity_id: Node ID to get output for
            iteration: Optional zero-based loop iteration to retrieve

        Returns:
            Activity output data or None if not found

        """
        data = self._activity_history_value(getattr(self, "activity_output_history", {}), activity_id, iteration)
        if data is None and iteration is None:
            data = self.resolver.get_namespace(activity_id) if self.resolver.has_namespace(activity_id) else None
        if data is None:
            return None
        return self._scrub_data(data)

    @workflow.query
    def get_activity_control(self, activity_id: str) -> dict[str, Any] | None:
        """Query the effective control data used for activity routing, if present."""
        return self.node_control_data.get(activity_id)

    @workflow.update
    async def get_activity_control_when_ready(
        self,
        activity_id: str,
        previous_control: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Wait until an activity's effective routing control is stored or advanced."""
        await workflow.wait_condition(
            lambda: (activity_id in self.node_control_data and self.node_control_data[activity_id] != previous_control),
            timeout=timedelta(seconds=30),
        )
        return self.node_control_data[activity_id]

    @workflow.update
    async def get_activity_output_when_ready(self, activity_id: str, iteration: int | None = None) -> dict[str, Any]:
        """Wait until activity output is stored in the resolver, then return it.

        Unlike the ``get_activity_output`` query, this update handler blocks
        inside the workflow until the resolver namespace is populated — eliminating
        the race where Temporal emits ACTIVITY_TASK_COMPLETED before the workflow
        loop stores the result.

        If the namespace is not populated within 30 seconds (e.g. the workflow
        errored without storing a result), ``wait_condition`` raises a Temporal
        exception. The caller in ``_query_activity_io`` catches this via
        ``except TemporalError`` and falls back to a sleep + query retry.
        """
        await workflow.wait_condition(
            lambda: self._activity_history_value(getattr(self, "activity_output_history", {}), activity_id, iteration)
            is not None
            or (iteration is None and self.resolver.has_namespace(activity_id)),
            timeout=timedelta(seconds=30),
        )
        data = self._activity_history_value(getattr(self, "activity_output_history", {}), activity_id, iteration)
        if data is None:
            data = self.resolver.get_namespace(activity_id)
        return self._scrub_data(data)

    @workflow.query
    def get_skipped_nodes(self) -> list[str]:
        """Query to get list of skipped node IDs.

        This is consumed by ActivitySyncService to sync skipped status to database.
        Nodes are skipped when they are on non-taken branches of conditional nodes,
        or are transitively unreachable through skipped predecessors.

        Returns:
            List of node IDs that were skipped due to control flow

        """
        return list(self.skipped_nodes)

    def _completed_node_ids(self) -> list[str]:
        """Node IDs whose namespace is marked ``status == "completed"``.

        This positive completion marker is set only on successful node
        completion (``_process_completed_task``). Failed nodes carry
        ``status == "failed"`` and skipped/disabled nodes have an empty
        namespace, so both are excluded without inferring completion from the
        absence of other states. Used by the ``get_completed_nodes`` query and
        surfaced in the completion result as ``completed_nodes`` so the activity
        finalizer has an authoritative source even if the query fails.
        """
        return [
            node_id
            for node_id, namespace in self.resolver.get_all_namespaces().items()
            if isinstance(namespace, dict) and namespace.get("status") == "completed"
        ]

    @workflow.query
    def get_completed_nodes(self) -> list[str]:
        """Query to get node IDs that completed successfully.

        Consumed by ActivitySyncService when finalizing an execution to mark
        sub-workflow activity rows COMPLETED: a sub-workflow node executes via
        an internal setup activity plus a child workflow, so no
        ACTIVITY_TASK_COMPLETED event ever reaches its per-node activity row.

        Returns:
            List of node IDs whose namespace is marked completed.

        """
        return self._completed_node_ids()

    @workflow.query
    def get_detached_nodes(self) -> list[str]:
        """Query to get list of detached node IDs.

        Detached nodes were in-flight when a converge ANY strategy fired.
        ActivitySyncService marks these CANCELLED rather than SKIPPED.

        Returns:
            List of node IDs that were detached due to converge ANY completion

        """
        return list(self._detached_nodes)

    @workflow.update
    async def get_replayed_node_timestamps_when_ready(
        self,
        activity_id: str,
    ) -> dict[str, str | None] | None:
        """Wait for a replayed node's recorded state, or report that there is none.

        A replayed node is recorded through the normal event path, so Temporal
        stamps it with this run's times and reports it as completed. The sync
        service asks here when the node completes so the recorded state can be
        applied over that: the source times, the status the source run ended in,
        and for a failure the reason it failed. Without the status a restored skip
        or an unselected failure would be written as a successful completion.

        This is an update rather than a query because the completed event can
        arrive before this workflow has stored the node's recorded state — a query
        would return an incomplete map, and since the event is consumed once the
        node's real outcome would be lost. The wait condition holds until the state
        lands, or until it is clear the activity is not a replay.

        Returns the source ``started_at``, ``completed_at``, ``status`` and
        ``error_details``, or None when this activity was an ordinary execution,
        meaning the caller should keep the event's own values.

        On timeout this **raises** rather than returning None. An ordinary
        execution is answered from the second half of the condition and never
        reaches the timeout, so the two are distinguishable and a raise is the
        honest signal: it says a node that *is* a replay did not have its state
        ready. The caller retries once, and failing that keeps Temporal's values —
        degrading the row's times and status rather than losing the record.
        """
        node_id = strip_loop_iteration_suffixes(activity_id)
        is_loop_record_restore = retry_loop_record_node_id(activity_id) is not None
        await workflow.wait_condition(
            lambda: (
                activity_id in self._restored_node_timestamps
                or (not is_loop_record_restore and node_id not in self._retry_replay_candidates)
            ),
            timeout=timedelta(seconds=5),
        )
        return self._restored_node_timestamps.get(activity_id)

    @workflow.query
    def get_replayed_node_timestamps_if_ready(
        self,
        activity_id: str,
    ) -> dict[str, str | None] | None:
        """Return the recorded state for a replayed node, when it is already available.

        The same answer as ``get_replayed_node_timestamps_when_ready`` without the
        wait, so the caller can read it without writing to Temporal's history. The
        sync service asks this first and falls back to the update only when it
        returns None — which is the node whose state has not landed yet, and the one
        case where waiting is what makes the answer correct.
        """
        node_id = strip_loop_iteration_suffixes(activity_id)
        if activity_id in self._restored_node_timestamps:
            return self._restored_node_timestamps[activity_id]
        if node_id not in self._retry_replay_candidates:
            return None
        return self._restored_node_timestamps.get(activity_id)

    @workflow.query
    def is_retry_from_failure(self) -> bool:
        """Whether this run is a retry from a failure point, rather than a whole-run retry.

        A query and not the execution's ``retried_from_execution_id`` lineage: a
        whole-execution retry carries that lineage too but has no replayed nodes to
        ask about, so the sync service would keep issuing updates that record
        nothing.

        Queried rather than updated because an update is written to Temporal's
        history. Asking once here, before any node completes, keeps ordinary runs
        and whole-execution retries from writing a history event per node.
        """
        return bool(self.retry_context)

    @workflow.query
    def get_pre_resolved_nodes(self) -> list[str]:
        """Query to get list of pre-resolved node IDs.

        Pre-resolved nodes had their outputs mocked during test execution
        and were not actually executed.

        Returns:
            List of node IDs that were pre-resolved with mock data

        """
        return list(self.pre_resolved_outputs.keys())

    @workflow.query
    def get_failed_nodes(self) -> dict[str, str]:
        """Query to get failed node IDs and their error messages.

        This is consumed by ActivitySyncService to sync failed status to database.
        Nodes fail when expression resolution or execution raises an exception
        before a Temporal activity is scheduled, so no Temporal event is emitted.

        Returns:
            Dict mapping node ID to error message

        """
        return {node_id: msg for node_id, msg in self.failed_nodes.items() if node_id not in self._cancelled_step_nodes}

    @workflow.query
    def get_cancelled_step_nodes(self) -> dict[str, str]:
        """Query cancelled sub-workflow step node IDs and their messages.

        Consumed by ActivitySyncService to sync these nodes to ActivityStatus.CANCELLED
        (mirroring get_detached_nodes). A cancelled child sub-workflow is a cancelled
        *step*: it stays in failed_nodes for flow-control but is reported here and
        excluded from get_failed_nodes, so it is persisted CANCELLED rather than FAILED.

        Returns:
            Dict mapping cancelled step node ID to its message.

        """
        return {
            node_id: self.failed_nodes.get(node_id, "Sub-workflow cancelled") for node_id in self._cancelled_step_nodes
        }
