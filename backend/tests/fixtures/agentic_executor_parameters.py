"""Helpers for constructing AgenticExecutorParameters in tests."""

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
