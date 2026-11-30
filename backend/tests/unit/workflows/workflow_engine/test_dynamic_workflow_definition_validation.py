"""Workflow-initialization validation tests for versioned script node types."""

from typing import Any
from uuid import uuid4

import pytest
from temporalio.client import WorkflowFailureError
from temporalio.exceptions import ApplicationError
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow


def _workflow(schema_version: str, node_type: str) -> dict[str, Any]:
    return {
        "schema_version": schema_version,
        "name": "script-validation",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [{"id": "script", "type": node_type, "parameters": {"code": "print('ignored')"}}],
        "edges": [{"from": "trigger", "to": "script"}],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("schema_version", "node_type"),
    [
        ("2.0.0", "script"),
        ("2.0.0", "script_python"),
        ("2.0.0", "script_bash"),
        ("2.1.0", "script"),
    ],
)
async def test_invalid_script_node_fails_before_activities(
    schema_version: str,
    node_type: str,
) -> None:
    """Invalid script node types fail before any activity or successor executes."""
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue="script-validation", workflows=[OrchestratorWorkflow]):
            handle = await env.client.start_workflow(
                OrchestratorWorkflow.run,
                args=[
                    _workflow(schema_version, node_type),
                    "execution-id",
                    "trigger",
                    {},
                ],
                id=f"script-validation-{uuid4()}",
                task_queue="script-validation",
            )

            with pytest.raises(WorkflowFailureError) as exc_info:
                await handle.result()

    cause = exc_info.value.cause
    assert isinstance(cause, ApplicationError)
    assert cause.type == "ConfigError"
    assert cause.non_retryable is True
    if node_type == "script":
        assert "script_python" in cause.message
        assert "script_bash" in cause.message
    else:
        assert "schema_version=2.1.0" in cause.message
