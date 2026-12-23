"""System-reserved step types cannot appear in caller-authored definitions."""

from typing import Any

from syntara.workflows.models.validation_finding import ValidationCategory, ValidationSeverity
from syntara.workflows.node_kinds import NODE_KINDS
from syntara.workflows.validators import workflow_validator

_SYSTEM_ONLY_KIND = "internal_activity"


def _definition_with_system_step_type() -> dict[str, Any]:
    return {
        "schema_version": "2.1.0",
        "name": "health-audit",
        "triggers": [{"id": "t1", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "n1",
                "name": "Health",
                "type": _SYSTEM_ONLY_KIND,
                "parameters": {"activity": "integration_health_check", "input": {}},
            }
        ],
        "edges": [{"from": "t1", "to": "n1"}],
    }


def test_system_only_kinds_are_excluded_from_the_authoring_catalog() -> None:
    assert _SYSTEM_ONLY_KIND not in NODE_KINDS


def test_collect_findings_reports_a_system_reserved_step_type() -> None:
    result = workflow_validator.collect_findings(_definition_with_system_step_type())

    assert not result.is_valid
    reserved = [
        finding
        for finding in result.findings
        if finding.severity == ValidationSeverity.error and finding.category == ValidationCategory.schema_violation
    ]
    assert [finding.message for finding in reserved] == [
        f"Node type '{_SYSTEM_ONLY_KIND}' is reserved for system workflows; "
        "user-authored workflow definitions cannot contain it."
    ]
    # The finding names the offending step so clients can point at it.
    assert [finding.node_id for finding in reserved] == ["n1"]


def test_system_definitions_still_pass_strict_validation() -> None:
    """The raising variant is used by the system workflow seeder and keeps accepting the step type."""
    workflow_validator.validate_workflow_definition(_definition_with_system_step_type())
