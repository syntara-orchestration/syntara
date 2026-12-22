"""Tests for Execution Target validation in workflow definitions."""

from unittest.mock import patch

import pytest

from syntara.core.exceptions import SafeValueError
from syntara.execution_plane.exceptions import (
    ExecutionPlaneInvalidResponseError,
    ExecutionPlaneUnavailableError,
)
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationSeverity
from syntara.workflows.validators import workflow_validator


@pytest.mark.asyncio
async def test_execution_target_validation_returns_structured_error_finding() -> None:
    error = SafeValueError("Workflow references Execution Targets that do not exist")

    with patch(
        "syntara.workflows.validators.workflow_definition.validate_execution_targets_for_authoring",
        side_effect=error,
    ):
        findings = await workflow_validator.collect_execution_target_findings({"nodes": []})

    assert len(findings) == 1
    assert findings[0].severity is ValidationSeverity.error
    assert findings[0].category is ValidationCategory.invalid_reference
    assert findings[0].message == "Workflow references Execution Targets that do not exist"


@pytest.mark.parametrize(
    "error",
    [
        ExecutionPlaneUnavailableError("Execution Plane is unavailable"),
        ExecutionPlaneInvalidResponseError("Execution Plane returned an invalid response"),
    ],
)
@pytest.mark.asyncio
async def test_execution_target_validation_returns_transient_failure_finding(error: Exception) -> None:
    with patch(
        "syntara.workflows.validators.workflow_definition.validate_execution_targets_for_authoring",
        side_effect=error,
    ):
        findings = await workflow_validator.collect_execution_target_findings({"nodes": []})

    assert len(findings) == 1
    assert findings[0].severity is ValidationSeverity.error
    assert findings[0].category is ValidationCategory.invalid_reference
    assert "could not be validated" in findings[0].message


@pytest.mark.asyncio
async def test_target_aware_collector_combines_schema_and_target_findings() -> None:
    definition = {
        "schema_version": "2.1.0",
        "name": "execution-target-validation",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [],
        "edges": [],
    }
    error = SafeValueError("Workflow references Execution Targets that do not exist")

    with patch(
        "syntara.workflows.validators.workflow_definition.validate_execution_targets_for_authoring",
        side_effect=error,
    ):
        result = await workflow_validator.collect_findings_with_execution_targets(definition)

    assert result.is_valid is False
    assert result.error_count == 1
    assert result.findings[0].category is ValidationCategory.invalid_reference
