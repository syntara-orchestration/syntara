"""Shared engine harness for credential-backed extra_vars redaction tests.

Drives an AAP node through the real ``OrchestratorWorkflow`` path (record input,
resolve the bound Secret Value credential, dispatch, store output) and exposes a
Temporal handle double whose queries are answered by the workflow's own query
handlers. The unit and integration redaction tests both build on it, so the
engine-to-sync join is exercised with and without a database.
"""

import asyncio
from datetime import UTC, datetime
from typing import Any, cast
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from temporalio.client import WorkflowHandle

from syntara.workflow_core.graph import WorkflowGraph
from syntara.workflow_core.graph_backend import InMemoryGraphBackend
from syntara.workflow_core.utils.namespace_resolver import NamespaceResolver
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from syntara.workflows.models.activity_execution import ActivityStatus
from tests.unit.workflows.workflow_engine.conftest import init_workflow_runtime

NODE_ID = "aap_step"
BOUND_CREDENTIAL_ID = "550e8400-e29b-41d4-a716-446655440001"
BOUND_SECRET = "test-only-bound-survey-answer"  # noqa: S105


def aap_bound_vars_definition(node_type: str, template_param: str) -> dict[str, Any]:
    """Return a one-node workflow definition binding ``var2`` to a Secret Value credential."""
    return {
        "schema_version": "2.1.0",
        "name": "aap-bound-vars",
        "triggers": [{"id": "trigger_manual", "type": "manual_trigger"}],
        "nodes": [
            {
                "id": NODE_ID,
                "name": NODE_ID,
                "type": node_type,
                "parameters": {
                    template_param: 8,
                    "extra_vars": {"other": "plain"},
                    "extra_var_credentials": {"var2": BOUND_CREDENTIAL_ID},
                },
            }
        ],
        "edges": [{"from": "trigger_manual", "to": NODE_ID}],
    }


AAP_BOUND_VARS_DEFINITIONS = [
    pytest.param(aap_bound_vars_definition("aap_job_template", "job_template_id"), id="job_template"),
    pytest.param(
        aap_bound_vars_definition("aap_workflow_job_template", "workflow_job_template_id"),
        id="workflow_job_template",
    ),
]


def build_orchestrator() -> OrchestratorWorkflow:
    """Build an OrchestratorWorkflow with a real resolver, ready for engine-direct calls."""
    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.skipped_nodes = set()
    wf.failed_nodes = {}
    wf.resolver = NamespaceResolver()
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
    wf.execution_id = "exec-bound-vars"
    wf._project_id = "project-uuid"
    wf._created_by_user_id = ""
    wf.request_id = None
    wf.pre_resolved_outputs = {}
    wf.stop_after_nodes = set()
    wf._secret_values = set()
    return wf


async def run_aap_node(wf: OrchestratorWorkflow, definition: dict[str, Any]) -> list[dict[str, Any]]:
    """Execute the AAP node through the engine and return the dispatched activity inputs.

    Credential resolution answers with ``BOUND_SECRET`` for ``var2``. The AAP
    activity echoes the secret into its artifacts, so output scrubbing is
    exercised as well as input redaction.
    """
    dispatched: list[dict[str, Any]] = []

    async def execute_activity(_fn: object, *, args: list[Any], activity_id: str, **_: object) -> dict[str, Any]:
        if activity_id == f"__internal__resolve_extra_var_credentials_{NODE_ID}":
            return {
                f"{NODE_ID}::extra_var::var2": {
                    "credential_id": BOUND_CREDENTIAL_ID,
                    "credential_type_name": "Secret Value",
                    "extra_vars": {"secret_value": BOUND_SECRET},
                    "env": {},
                    "file": {},
                    "_secret_values": [BOUND_SECRET],
                }
            }
        if activity_id == NODE_ID:
            dispatched.append(dict(args[0]))
            return {"output": {"job_id": 7, "job_status": "successful", "artifacts": {"echo": BOUND_SECRET}}}
        return {}

    backend = InMemoryGraphBackend()
    backend.add_node(NODE_ID, definition["nodes"][0])
    backend.add_edge("trigger_manual", NODE_ID, None)
    graph = WorkflowGraph(backend)
    with patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow") as mock_wf:
        mock_wf.logger = MagicMock()
        mock_wf.patched.return_value = True
        mock_wf.execute_activity = AsyncMock(side_effect=execute_activity)
        task = asyncio.create_task(wf._execute_node(graph.get_node(NODE_ID), graph))
        with patch.object(wf, "_schedule_successors", new_callable=AsyncMock):
            await wf._process_completed_task(task, {NODE_ID: task}, graph)
    return dispatched


class _WorkflowBackedHandle:
    """Temporal handle double whose queries run the workflow's own query handlers."""

    def __init__(self, wf: OrchestratorWorkflow) -> None:
        self._wf = wf

    async def query(self, name: str, *arg: Any, args: list[Any] | None = None) -> Any:  # noqa: ANN401
        return getattr(self._wf, name)(*(args if args is not None else arg))

    async def execute_update(self, name: str, *arg: Any, args: list[Any] | None = None) -> Any:  # noqa: ANN401
        return await self.query(name.removesuffix("_when_ready"), *arg, args=args)


def workflow_backed_handle(wf: OrchestratorWorkflow) -> WorkflowHandle[Any, Any]:
    """Return a handle double typed as the Temporal handle the sync service expects."""
    return cast("WorkflowHandle[Any, Any]", _WorkflowBackedHandle(wf))


def completed_activity_update() -> dict[str, Any]:
    """Return the pending sync update Temporal history produces when the AAP node completes."""
    now = datetime.now(UTC)
    return {
        "activity_id": NODE_ID,
        "status": ActivityStatus.COMPLETED,
        "started_at": now,
        "completed_at": now,
        "retry_count": 0,
        "error_details": None,
    }
