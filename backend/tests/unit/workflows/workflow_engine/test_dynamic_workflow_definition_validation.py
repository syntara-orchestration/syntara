"""Workflow-initialization validation tests for versioned script node types."""

import asyncio
from typing import Any

import pytest
from temporalio.exceptions import ApplicationError

from syntara.workflow_runtime.engines.temporal import dynamic_workflow
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow


def _workflow(schema_version: str, node_type: str) -> dict[str, Any]:
    return {
        "schema_version": schema_version,
        "name": "script-validation",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [{"id": "script", "type": node_type, "parameters": {"code": "print('ignored')"}}],
        "edges": [{"from": "trigger", "to": "script"}],
    }


def test_startup_validation_failure_returns_failed_result() -> None:
    """A pre-activity validation failure returns a failed workflow result."""
    workflow = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    definition = _workflow("2.1.0", "wait")
    definition["nodes"][0]["parameters"] = {"duration": 0}

    result = asyncio.run(workflow.run(definition, "execution-1", "trigger", {}))

    assert result["status"] == "failed"
    assert result["execution_id"] == "execution-1"
    failure = result["failed_activities"]["workflow_definition"]
    assert failure.startswith("Invalid workflow definition:")
    assert "duration" in failure
    assert "greater than or equal to 1" in failure


def test_extra_node_parameter_fails_full_definition_validation() -> None:
    """A parameter rejected by the runtime model fails before execution."""
    workflow = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    definition = _workflow("2.1.0", "script_bash")
    definition["nodes"][0]["parameters"]["credential_id"] = "00000000-0000-0000-0000-000000000000"

    with pytest.raises(ApplicationError) as exc_info:
        workflow._validate_workflow_definition(definition)

    assert exc_info.value.type == "ConfigError"
    assert exc_info.value.non_retryable is True
    assert "Invalid workflow definition" in exc_info.value.message
    assert "credential_id" in exc_info.value.message


def test_valid_definition_passes_full_definition_validation() -> None:
    """A definition accepted by the runtime model passes the startup gate."""
    workflow = OrchestratorWorkflow.__new__(OrchestratorWorkflow)

    workflow._validate_workflow_definition(_workflow("2.1.0", "script_bash"))


def test_internal_activity_definition_passes_full_definition_validation() -> None:
    """Built-in internal activity nodes remain valid runtime definitions."""
    workflow = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    definition = _workflow("2.1.0", "internal_activity")
    definition["nodes"][0]["parameters"] = {
        "activity": "document_conversion",
        "input": {"file_id": "${trigger.file_id}"},
    }

    workflow._validate_workflow_definition(definition)


def test_full_definition_validation_is_disabled_for_pre_patch_replay(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Histories recorded before the patch keep their original validation."""
    monkeypatch.setattr(dynamic_workflow, "_use_full_workflow_definition_validation", lambda: False)
    workflow = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    definition = _workflow("2.1.0", "script_bash")
    definition["nodes"][0]["parameters"]["credential_id"] = "00000000-0000-0000-0000-000000000000"

    workflow._validate_workflow_definition(definition)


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
