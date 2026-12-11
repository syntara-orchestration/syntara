"""Integration tests for V2 workflow execution patterns through real Temporal.

Verifies that V2 workflow execution patterns (condition routing, loops, switch,
converge strategies, expression resolution, continue-on-failure) work correctly
when dispatched through a real Temporal test server.

These complement the 210+ unit tests (which mock Temporal) and the E2E tests
(which require the full API stack). This tier uses a Temporal test server and PostgreSQL testcontainer, with the
execution-plane worker running real scripts. Automatic time skipping is disabled
while external execution-plane work is in progress.

Story: AAP-74236 — E2E Testing for V2 Schema
"""

import asyncio
from collections.abc import Callable, Sequence
from typing import Any

import pytest
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from syntara.workflow_runtime.engines.temporal.activities.condition import condition
from syntara.workflow_runtime.engines.temporal.activities.converge import converge
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import (
    execute_bash_script_activity,
    execute_python_script_activity,
)
from syntara.workflow_runtime.engines.temporal.activities.loop import loop
from syntara.workflow_runtime.engines.temporal.activities.manual_trigger import manual_trigger
from syntara.workflow_runtime.engines.temporal.activities.runtime_settings_activity import (
    fetch_workflow_runtime_settings,
)
from syntara.workflow_runtime.engines.temporal.activities.switch import switch
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import TemporalExecutionService
from syntara.workflows.models.execution import Execution

_V2_ACTIVITIES: Sequence[Callable[..., Any]] = [
    execute_python_script_activity,
    execute_bash_script_activity,
    manual_trigger,
    condition,
    converge,
    loop,
    switch,
    fetch_workflow_runtime_settings,
]


def _manual_trigger() -> dict[str, Any]:
    return {"id": "trigger", "type": "manual_trigger", "parameters": {}}


_WORKFLOW_RESULT_TIMEOUT = 30


async def _run_workflow(
    temporal_env: WorkflowEnvironment,
    test_execution: Execution,
    task_queue: str,
    workflow_def: dict[str, Any],
) -> dict[str, Any]:
    """Start a workflow, wait for completion, and return the raw Temporal result.

    Bypasses the Pydantic WorkflowResultResponse (which drops extra fields)
    and returns the raw dict from Temporal so tests can inspect all fields
    including ``failed_activities``.
    """
    async with Worker(
        temporal_env.client,
        task_queue=task_queue,
        workflows=[OrchestratorWorkflow],
        activities=_V2_ACTIVITIES,
    ):
        svc = TemporalExecutionService(
            temporal_client=temporal_env.client,
            task_queue=task_queue,
        )
        start = await svc.start_workflow(
            execution_id=str(test_execution.id),
            workflow_def=workflow_def,
            workflow_name="v2-pattern-test",
            trigger_node_id="trigger",
            include_node_results=True,
            workflow_metadata={
                "workflow_context": {
                    "workflow": {"project_id": str(test_execution.project_id), "id": str(test_execution.workflow_id)}
                }
            },
        )
        handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
        raw: dict[str, Any] = await asyncio.wait_for(handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
        return raw


@pytest.mark.integration
@pytest.mark.asyncio
class TestConditionRouting:
    """Verify condition node evaluates expressions and routes to the correct branch."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "cond",
                        "type": "condition",
                        "parameters": {"condition": "1 == 1"},
                    },
                    {
                        "id": "on_true",
                        "type": "script_bash",
                        "parameters": {"code": "echo true_path"},
                    },
                    {
                        "id": "on_false",
                        "type": "script_bash",
                        "parameters": {"code": "echo false_path"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "cond"},
                    {"from": "cond", "to": "on_true", "from_port": "true"},
                    {"from": "cond", "to": "on_false", "from_port": "false"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_condition_true_branch(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """When condition evaluates to true, the true-branch script runs and the false-branch is skipped."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-cond-true",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        assert "on_true" in result["completed_activities"]
        assert "on_false" not in result["completed_activities"]

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "cond",
                        "type": "condition",
                        "parameters": {"condition": "1 == 2"},
                    },
                    {
                        "id": "on_true",
                        "type": "script_bash",
                        "parameters": {"code": "echo true_path"},
                    },
                    {
                        "id": "on_false",
                        "type": "script_bash",
                        "parameters": {"code": "echo false_path"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "cond"},
                    {"from": "cond", "to": "on_true", "from_port": "true"},
                    {"from": "cond", "to": "on_false", "from_port": "false"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_condition_false_branch(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """When condition evaluates to false, the false-branch script runs."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-cond-false",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        assert "on_false" in result["completed_activities"]
        assert "on_true" not in result["completed_activities"]


@pytest.mark.integration
@pytest.mark.asyncio
class TestLoopExecution:
    """Verify loop nodes iterate correctly through Temporal."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "loop_node",
                        "type": "loop",
                        "parameters": {"type": "for_each", "items": '["a", "b", "c"]'},
                    },
                    {
                        "id": "body",
                        "type": "script_bash",
                        "parameters": {"code": "echo iteration"},
                    },
                    {
                        "id": "after_loop",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "loop_node"},
                    {"from": "loop_node", "to": "body", "from_port": "iterate"},
                    {"from": "loop_node", "to": "after_loop", "from_port": "complete"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_for_each_loop(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """for_each loop iterates over items list and executes body for each item."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-foreach",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        assert "after_loop" in result["completed_activities"]
        assert "body" in result["completed_activities"]

        loop_output = result["activity_outputs"].get("loop_node", {})
        assert loop_output.get("iteration_count") == 3

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "loop_node",
                        "type": "loop",
                        "parameters": {
                            "type": "do_while",
                            "condition": "False",
                            "max_iterations": 10,
                        },
                    },
                    {
                        "id": "body",
                        "type": "script_bash",
                        "parameters": {"code": "echo iteration"},
                    },
                    {
                        "id": "after_loop",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "loop_node"},
                    {"from": "loop_node", "to": "body", "from_port": "iterate"},
                    {"from": "loop_node", "to": "after_loop", "from_port": "complete"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_do_while_loop(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """do_while loop executes body at least once, then checks condition."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-dowhile",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        assert "body" in result["completed_activities"]
        assert "after_loop" in result["completed_activities"]

        loop_output = result["activity_outputs"].get("loop_node", {})
        assert loop_output.get("iteration_count") == 1


@pytest.mark.integration
@pytest.mark.asyncio
class TestSwitchRouting:
    """Verify switch node evaluates cases and routes to the matching port."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "sw",
                        "type": "switch",
                        "parameters": {
                            "cases": [
                                {"port": "case_a", "label": "A", "condition": "1 == 2"},
                                {"port": "case_b", "label": "B", "condition": "1 == 1"},
                            ],
                            "default_port": "fallback",
                        },
                    },
                    {
                        "id": "branch_a",
                        "type": "script_bash",
                        "parameters": {"code": "echo A"},
                    },
                    {
                        "id": "branch_b",
                        "type": "script_bash",
                        "parameters": {"code": "echo B"},
                    },
                    {
                        "id": "branch_default",
                        "type": "script_bash",
                        "parameters": {"code": "echo default"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "sw"},
                    {"from": "sw", "to": "branch_a", "from_port": "case_a"},
                    {"from": "sw", "to": "branch_b", "from_port": "case_b"},
                    {"from": "sw", "to": "branch_default", "from_port": "fallback"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_switch_routes_to_matching_case(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Switch evaluates cases in order and routes to the first match."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-switch",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        assert "branch_b" in result["completed_activities"]
        assert "branch_a" not in result["completed_activities"]
        assert "branch_default" not in result["completed_activities"]

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "sw",
                        "type": "switch",
                        "parameters": {
                            "cases": [
                                {"port": "case_a", "label": "A", "condition": "1 == 2"},
                            ],
                            "default_port": "fallback",
                        },
                    },
                    {
                        "id": "branch_a",
                        "type": "script_bash",
                        "parameters": {"code": "echo A"},
                    },
                    {
                        "id": "branch_default",
                        "type": "script_bash",
                        "parameters": {"code": "echo default"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "sw"},
                    {"from": "sw", "to": "branch_a", "from_port": "case_a"},
                    {"from": "sw", "to": "branch_default", "from_port": "fallback"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_switch_routes_to_default(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Switch falls through to default port when no case matches."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-switch-default",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        assert "branch_default" in result["completed_activities"]
        assert "branch_a" not in result["completed_activities"]


@pytest.mark.integration
@pytest.mark.asyncio
class TestConvergeStrategies:
    """Verify converge node strategies work through real Temporal execution."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "branch_a",
                        "type": "script_bash",
                        "parameters": {"code": "echo A"},
                    },
                    {
                        "id": "branch_b",
                        "type": "script_bash",
                        "parameters": {"code": "echo B"},
                    },
                    {
                        "id": "join",
                        "type": "converge",
                        "parameters": {},
                    },
                    {
                        "id": "final",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "branch_a"},
                    {"from": "trigger", "to": "branch_b"},
                    {"from": "branch_a", "to": "join"},
                    {"from": "branch_b", "to": "join"},
                    {"from": "join", "to": "final"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_converge_all_waits_for_both_branches(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Converge with default 'all' strategy waits for every branch to complete."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-converge-all",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        completed = result["completed_activities"]
        assert "branch_a" in completed
        assert "branch_b" in completed
        assert "join" in completed
        assert "final" in completed

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "branch_a",
                        "type": "script_bash",
                        "parameters": {"code": "echo A"},
                    },
                    {
                        "id": "branch_b",
                        "type": "script_bash",
                        "parameters": {"code": "echo B"},
                    },
                    {
                        "id": "join",
                        "type": "converge",
                        "parameters": {"strategy": "any", "n_required": 1},
                    },
                    {
                        "id": "final",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "branch_a"},
                    {"from": "trigger", "to": "branch_b"},
                    {"from": "branch_a", "to": "join"},
                    {"from": "branch_b", "to": "join"},
                    {"from": "join", "to": "final"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_converge_any_fires_after_n_required(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Converge with 'any' strategy and n_required=1 fires after the first branch completes."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-converge-any",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        assert "join" in result["completed_activities"]
        assert "final" in result["completed_activities"]

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "branch_a",
                        "type": "script_bash",
                        "parameters": {"code": "echo A"},
                    },
                    {
                        "id": "branch_b",
                        "type": "script_bash",
                        "parameters": {"code": "echo B"},
                    },
                    {
                        "id": "join",
                        "type": "converge",
                        "parameters": {"strategy": "any", "n_required": 1},
                    },
                    {
                        "id": "side_action",
                        "type": "script_bash",
                        "parameters": {"code": "echo side"},
                    },
                    {
                        "id": "final",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "branch_a"},
                    {"from": "trigger", "to": "branch_b"},
                    {"from": "branch_a", "to": "join"},
                    {"from": "branch_b", "to": "join"},
                    {"from": "branch_b", "to": "side_action"},
                    {"from": "join", "to": "final"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_converge_any_off_section_node_does_not_cause_engine_error(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Converge ANY must not crash the engine when a predecessor has off-section successors.

        This is an invalid graph shape that will be rejected by future validation.
        The engine must handle it gracefully today.

        In Temporal's time-skipping environment both branches complete before the converge
        evaluates, so branch_b is already resolved and side_action is scheduled normally.
        The bounded-BFS fix (which prevents premature skip propagation when branch_b is
        un-scheduled) is verified by the unit tests; this test is a smoke-test that the
        engine produces a clean completion and does not error.

        Graph:
            trigger -> branch_a -> join (ANY n=1) -> final
                    -> branch_b -> join
                       branch_b -> side_action   (off-section: not on any path to join)
        """
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-converge-any-off-section",
            test_workflow_definition,
        )

        # Main converge path must complete. side_action may or may not run depending
        # on whether branch_b completes before or after converge fires — that race is
        # timing-dependent and not what this test verifies. The engine must not crash
        # and must not report side_action as failed regardless of outcome.
        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        assert "join" in result["completed_activities"]
        assert "final" in result["completed_activities"]
        assert "side_action" not in result.get("failed_activities", {})


@pytest.mark.integration
@pytest.mark.asyncio
class TestExpressionResolution:
    """Verify template expressions resolve upstream node outputs at runtime."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "script_a",
                        "type": "script_bash",
                        "parameters": {"code": "echo hello_from_a"},
                    },
                    {
                        "id": "script_b",
                        "type": "script_bash",
                        "parameters": {
                            "code": "echo received: ${script_a.stdout}",
                        },
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "script_a"},
                    {"from": "script_a", "to": "script_b"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_downstream_node_receives_upstream_output(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Script B references ${script_a.stdout} and receives the resolved value."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-expr-resolve",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        assert "script_a" in result["completed_activities"]
        assert "script_b" in result["completed_activities"]

        script_b_output = result["activity_outputs"].get("script_b", {})
        assert "hello_from_a" in script_b_output.get("stdout", "")


@pytest.mark.integration
@pytest.mark.asyncio
class TestContinueOnFailure:
    """Verify continue_on_failure allows downstream execution after a node failure."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "failing_node",
                        "type": "script_bash",
                        "parameters": {"code": "exit 1"},
                        "settings": {"continue_on_failure": True},
                    },
                    {
                        "id": "next_node",
                        "type": "script_bash",
                        "parameters": {"code": "echo survived"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "failing_node"},
                    {"from": "failing_node", "to": "next_node"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_continue_on_failure_executes_next_node(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """When continue_on_failure is true, a failing node does not block downstream."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-cof",
            test_workflow_definition,
        )

        assert result["status"] == "completed_with_errors", f"Unexpected workflow result: {result!r}"
        assert "failing_node" in result["failed_activities"]
        assert "next_node" in result["completed_activities"]


@pytest.mark.integration
@pytest.mark.asyncio
class TestLoopConvergeInteraction:
    """Verify converge waits for a loop predecessor to finish all iterations."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "loop_node",
                        "type": "loop",
                        "parameters": {"type": "for_each", "items": '["x", "y", "z"]'},
                    },
                    {
                        "id": "body",
                        "type": "script_bash",
                        "parameters": {"code": "echo iteration"},
                    },
                    {
                        "id": "branch_b",
                        "type": "script_bash",
                        "parameters": {"code": "echo parallel"},
                    },
                    {
                        "id": "join",
                        "type": "converge",
                        "parameters": {},
                    },
                    {
                        "id": "final",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "loop_node"},
                    {"from": "trigger", "to": "branch_b"},
                    {"from": "loop_node", "to": "body", "from_port": "iterate"},
                    {"from": "body", "to": "loop_node", "to_port": "iterate"},
                    {"from": "loop_node", "to": "join", "from_port": "complete"},
                    {"from": "branch_b", "to": "join"},
                    {"from": "join", "to": "final"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_loop_and_parallel_branch_converge_all(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Converge ALL waits for a for_each loop to complete all iterations before firing.

        Graph:
            trigger -> loop_node --(iterate)--> body --> loop_node
                    |                --(complete)--> join (converge ALL) -> final
                    -> branch_b -------------------------^
        """
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-loop-converge-all",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        completed = result["completed_activities"]
        assert "loop_node" in completed
        assert "body" in completed
        assert "branch_b" in completed
        assert "join" in completed
        assert "final" in completed

        loop_output = result["activity_outputs"].get("loop_node", {})
        assert loop_output.get("iteration_count") == 3

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "loop_node",
                        "type": "loop",
                        "parameters": {"type": "for_each", "items": '["a", "b"]'},
                    },
                    {
                        "id": "body",
                        "type": "script_bash",
                        "parameters": {"code": "echo step"},
                    },
                    {
                        "id": "branch_b",
                        "type": "script_bash",
                        "parameters": {"code": "echo fast"},
                    },
                    {
                        "id": "join",
                        "type": "converge",
                        "parameters": {"strategy": "any", "n_required": 2},
                    },
                    {
                        "id": "final",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "loop_node"},
                    {"from": "trigger", "to": "branch_b"},
                    {"from": "loop_node", "to": "body", "from_port": "iterate"},
                    {"from": "body", "to": "loop_node", "to_port": "iterate"},
                    {"from": "loop_node", "to": "join", "from_port": "complete"},
                    {"from": "branch_b", "to": "join"},
                    {"from": "join", "to": "final"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_loop_converge_any(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Converge ANY with n_required=2 waits for both a loop and a parallel branch.

        The loop must fully complete (not just finish one iteration) before it
        counts as a satisfied predecessor.

        Graph:
            trigger -> loop_node --(iterate)--> body --> loop_node
                    |                --(complete)--> join (converge ANY n=2) -> final
                    -> branch_b -------------------------^
        """
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-loop-converge-any",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        completed = result["completed_activities"]
        assert "loop_node" in completed
        assert "branch_b" in completed
        assert "join" in completed
        assert "final" in completed

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "loop_node",
                        "type": "loop",
                        "parameters": {"type": "for_each", "items": '["a", "b", "c"]'},
                    },
                    {
                        "id": "body",
                        "type": "script_bash",
                        "parameters": {"code": "echo step"},
                    },
                    {
                        "id": "fast_branch",
                        "type": "script_bash",
                        "parameters": {"code": "echo fast"},
                    },
                    {
                        "id": "join",
                        "type": "converge",
                        "parameters": {"strategy": "any", "n_required": 1},
                    },
                    {
                        "id": "final",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "loop_node"},
                    {"from": "trigger", "to": "fast_branch"},
                    {"from": "loop_node", "to": "body", "from_port": "iterate"},
                    {"from": "body", "to": "loop_node", "to_port": "iterate"},
                    {"from": "loop_node", "to": "join", "from_port": "complete"},
                    {"from": "fast_branch", "to": "join"},
                    {"from": "join", "to": "final"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_converge_any_fires_without_waiting_for_loop(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Converge ANY n_required=1 fires as soon as the fast branch completes.

        The loop is still iterating when the fast branch finishes, but the
        converge should not wait for it — n_required=1 is already satisfied.
        The workflow must still complete cleanly (loop finishes in the background).

        Graph:
            trigger -> loop_node --(iterate)--> body --> loop_node
                    |                --(complete)--> join (converge ANY n=1) -> final
                    -> fast_branch ----------------------^
        """
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-loop-converge-any-n1",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        completed = result["completed_activities"]
        assert "fast_branch" in completed
        assert "join" in completed
        assert "final" in completed

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "loop_node",
                        "type": "loop",
                        "parameters": {"type": "for_each", "items": "[]"},
                    },
                    {
                        "id": "body",
                        "type": "script_bash",
                        "parameters": {"code": "echo never"},
                    },
                    {
                        "id": "branch_b",
                        "type": "script_bash",
                        "parameters": {"code": "echo fast"},
                    },
                    {
                        "id": "join",
                        "type": "converge",
                        "parameters": {},
                    },
                    {
                        "id": "final",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "loop_node"},
                    {"from": "trigger", "to": "branch_b"},
                    {"from": "loop_node", "to": "body", "from_port": "iterate"},
                    {"from": "body", "to": "loop_node", "to_port": "iterate"},
                    {"from": "loop_node", "to": "join", "from_port": "complete"},
                    {"from": "branch_b", "to": "join"},
                    {"from": "join", "to": "final"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_empty_for_each_loop_converges(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """A for_each loop over an empty list completes immediately and satisfies converge.

        With items=[], the loop activity returns next_port="complete" on its
        first (and only) invocation. The converge must treat this as a finished
        predecessor, not as still-iterating.

        Graph:
            trigger -> loop_node (items=[]) --(complete)--> join (converge ALL) -> final
                    -> branch_b --------------------------------^
        """
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-empty-loop-converge",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        completed = result["completed_activities"]
        assert "loop_node" in completed
        assert "branch_b" in completed
        assert "join" in completed
        assert "final" in completed
        assert "body" not in completed

        loop_output = result["activity_outputs"].get("loop_node", {})
        assert loop_output.get("iteration_count") == 0

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "loop_node",
                        "type": "loop",
                        "parameters": {"type": "for_each", "items": '["a", "b"]'},
                    },
                    {
                        "id": "failing_body",
                        "type": "script_bash",
                        "parameters": {"code": "exit 1"},
                    },
                    {
                        "id": "branch_b",
                        "type": "script_bash",
                        "parameters": {"code": "echo ok"},
                    },
                    {
                        "id": "join",
                        "type": "converge",
                        "parameters": {},
                    },
                    {
                        "id": "final",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "loop_node"},
                    {"from": "trigger", "to": "branch_b"},
                    {"from": "loop_node", "to": "failing_body", "from_port": "iterate"},
                    {"from": "failing_body", "to": "loop_node", "to_port": "iterate"},
                    {"from": "loop_node", "to": "join", "from_port": "complete"},
                    {"from": "branch_b", "to": "join"},
                    {"from": "join", "to": "final"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_loop_body_failure_blocks_converge(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """When a loop body fails (no CoF), the loop fails and converge ALL does not fire.

        Graph:
            trigger -> loop_node --(iterate)--> failing_body --> loop_node
                    |                --(complete)--> join (converge ALL) -> final
                    -> branch_b --------------------------------^
        """
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-loop-fail-converge",
            test_workflow_definition,
        )

        assert result["status"] == "failed", f"Unexpected workflow result: {result!r}"
        assert "failing_body" in result.get("failed_activities", {})
        assert "loop_node" in result.get("failed_activities", {})
        assert "final" not in result.get("completed_activities", [])


@pytest.mark.integration
@pytest.mark.asyncio
class TestMixedPatterns:
    """Verify combined execution patterns work together through Temporal."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "triggers": [_manual_trigger()],
                "nodes": [
                    {
                        "id": "cond",
                        "type": "condition",
                        "parameters": {"condition": "1 == 1"},
                    },
                    {
                        "id": "para_a",
                        "type": "script_bash",
                        "parameters": {"code": "echo A"},
                    },
                    {
                        "id": "para_b",
                        "type": "script_bash",
                        "parameters": {"code": "echo B"},
                    },
                    {
                        "id": "join",
                        "type": "converge",
                        "parameters": {},
                    },
                    {
                        "id": "final",
                        "type": "script_bash",
                        "parameters": {"code": "echo done"},
                    },
                    {
                        "id": "skipped_branch",
                        "type": "script_bash",
                        "parameters": {"code": "echo never"},
                    },
                ],
                "edges": [
                    {"from": "trigger", "to": "cond"},
                    {"from": "cond", "to": "para_a", "from_port": "true"},
                    {"from": "cond", "to": "para_b", "from_port": "true"},
                    {"from": "cond", "to": "skipped_branch", "from_port": "false"},
                    {"from": "para_a", "to": "join"},
                    {"from": "para_b", "to": "join"},
                    {"from": "join", "to": "final"},
                ],
            }
        ],
        indirect=True,
    )
    async def test_condition_then_parallel_converge(
        self, temporal_env: WorkflowEnvironment, test_execution: Execution, test_workflow_definition: dict[str, Any]
    ) -> None:
        """Condition routes to true branch which fans out to parallel nodes, then converges."""
        result = await _run_workflow(
            temporal_env,
            test_execution,
            "v2-mixed",
            test_workflow_definition,
        )

        assert result["status"] == "completed", f"Unexpected workflow result: {result!r}"
        completed = result["completed_activities"]
        assert "cond" in completed
        assert "para_a" in completed
        assert "para_b" in completed
        assert "join" in completed
        assert "final" in completed
        assert "skipped_branch" not in completed
