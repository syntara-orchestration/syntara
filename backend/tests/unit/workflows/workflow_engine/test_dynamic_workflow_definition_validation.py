"""Workflow-initialization validation tests for versioned script node types."""

from typing import Any

import pytest
from temporalio.exceptions import ApplicationError

from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow


def _workflow(schema_version: str, node_type: str) -> dict[str, Any]:
    return {
        "schema_version": schema_version,
        "name": "script-validation",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [{"id": "script", "type": node_type, "parameters": {"code": "print('ignored')"}}],
        "edges": [{"from": "trigger", "to": "script"}],
    }


@pytest.mark.parametrize(
    ("schema_version", "node_type"),
    [
        ("2.0.0", "script"),
        ("2.0.0", "script_python"),
        ("2.0.0", "script_bash"),
        ("2.1.0", "script"),
    ],
)
def test_invalid_script_node_fails_before_activities(
    schema_version: str,
    node_type: str,
) -> None:
    """Invalid script node types fail before any activity or successor executes."""
    workflow = OrchestratorWorkflow.__new__(OrchestratorWorkflow)

    with pytest.raises(ApplicationError) as exc_info:
        workflow._validate_workflow_definition(_workflow(schema_version, node_type))

    assert exc_info.value.type == "ConfigError"
    assert exc_info.value.non_retryable is True
    if node_type == "script":
        assert "script_python" in exc_info.value.message
        assert "script_bash" in exc_info.value.message
    else:
        assert "schema_version=2.1.0" in exc_info.value.message
