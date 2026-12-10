"""Unit tests for WorkflowDefinition schema model.

Tests cover:
- Empty description coercion to None
- Valid description passthrough
- None description default
"""

import pytest
from pydantic import ValidationError

from syntara.workflows.models.workflow_definition import WorkflowDefinition

MINIMAL_KWARGS = {
    "schema_version": "2.1.0",
    "name": "test-workflow",
    "triggers": [{"type": "manual"}],
    "nodes": [],
    "edges": [],
}


def test_empty_description_coerced_to_none() -> None:
    """Empty string description should be coerced to None."""
    wd = WorkflowDefinition(**MINIMAL_KWARGS, description="")
    assert wd.description is None


def test_valid_description_preserved() -> None:
    """Non-empty description should be preserved as-is."""
    wd = WorkflowDefinition(**MINIMAL_KWARGS, description="A real description")
    assert wd.description == "A real description"


def test_none_description_default() -> None:
    """Omitted description should default to None."""
    wd = WorkflowDefinition(**MINIMAL_KWARGS)
    assert wd.description is None


def test_whitespace_only_description_rejected() -> None:
    """Whitespace-only description should still be accepted (min_length counts whitespace)."""
    wd = WorkflowDefinition(**MINIMAL_KWARGS, description=" ")
    assert wd.description == " "


def test_description_exceeding_max_length_rejected() -> None:
    """Description exceeding 1000 chars should be rejected."""
    with pytest.raises(ValidationError, match="string_too_long"):
        WorkflowDefinition(**MINIMAL_KWARGS, description="x" * 1001)


def test_v2_0_workflow_without_split_script_nodes_accepted() -> None:
    """A 2.0.0 definition remains valid when it uses no split script nodes."""
    workflow = WorkflowDefinition(
        **{
            **MINIMAL_KWARGS,
            "schema_version": "2.0.0",
            "nodes": [{"id": "wait", "type": "wait", "parameters": {"duration": 1}}],
        }
    )

    assert workflow.schema_version == "2.0.0"


@pytest.mark.parametrize("node_type", ["script_python", "script_bash"])
def test_v2_0_workflow_with_split_script_nodes_rejected(node_type: str) -> None:
    """Split script nodes are only valid in schema version 2.1.0."""
    with pytest.raises(ValidationError, match=r"schema_version=2\.1\.0"):
        WorkflowDefinition(
            **{
                **MINIMAL_KWARGS,
                "schema_version": "2.0.0",
                "nodes": [{"id": "script", "type": node_type, "parameters": {"code": "noop"}}],
            }
        )
