"""Helpers for constructing AgenticExecutorParameters in tests."""

from typing import Any

from syntara.workflow_core.models import AgenticExecutorParameters

AGENTIC_TEST_CREDENTIAL_ID = "550e8400-e29b-41d4-a716-446655440000"


def make_agentic_executor_parameters(**overrides: object) -> AgenticExecutorParameters:
    """Build parameters with publish-required credential_id unless explicitly overridden."""
    defaults: dict[str, object] = {
        "prompt": "Test prompt",
        "credential_id": AGENTIC_TEST_CREDENTIAL_ID,
    }
    defaults.update(overrides)
    return AgenticExecutorParameters.model_validate(defaults)


def minimal_agentic_activity_config(**overrides: object) -> dict[str, Any]:
    """Raw dict passed to execute_agentic_activity in unit tests."""
    defaults: dict[str, Any] = {
        "prompt": "Test prompt",
        "credential_id": AGENTIC_TEST_CREDENTIAL_ID,
    }
    defaults.update(overrides)
    return defaults
