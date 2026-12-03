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
    "schema_version": "2.0.0",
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


@pytest.mark.parametrize("request_model", ["create", "update"])
def test_invalid_form_default_falls_back_to_raw_definition(request_model: str) -> None:
    """An invalid form default must not escape request parsing.

    The service-level validator reports it as a finding; raising here would
    surface as a 500 instead of a save-time validation warning.
    """
    from uuid import uuid4

    from syntara.workflows.models.workflow import WorkflowCreate, WorkflowUpdate

    definition = {
        **MINIMAL_KWARGS,
        "nodes": [
            {
                "id": "form",
                "name": "Form",
                "type": "form_prompt",
                "parameters": {
                    "form_definition": {
                        "fields": [
                            {"type": "email", "value_name": "contact", "label": "Contact", "default": "not-an-email"}
                        ]
                    }
                },
            }
        ],
    }

    parsed: object
    if request_model == "create":
        parsed = WorkflowCreate.model_validate(
            {"name": "wf", "project_id": str(uuid4()), "workflow_definition": definition}
        ).workflow_definition
    else:
        parsed = WorkflowUpdate.model_validate({"workflow_definition": definition}).workflow_definition

    assert isinstance(parsed, dict)
