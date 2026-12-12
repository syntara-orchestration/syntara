"""Tests for shared credential bindings across node parameter models."""

from collections.abc import Callable
from typing import Any

import pytest

from syntara.workflow_core.models import (
    AAPJobTemplateExecutorParameters,
    AAPWorkflowJobTemplateExecutorParameters,
    APIExecutorParameters,
    ApprovalNodeParameters,
    HTTPMethod,
    PythonScriptExecutorParameters,
)
from tests.fixtures.agentic_executor_parameters import make_agentic_executor_parameters


@pytest.mark.parametrize(
    ("factory", "label"),
    [
        (
            lambda: PythonScriptExecutorParameters(code="pass"),
            "script_python",
        ),
        (lambda: APIExecutorParameters(method=HTTPMethod.GET), "http_request"),
        (lambda: make_agentic_executor_parameters(prompt="test"), "agentic"),
        (ApprovalNodeParameters, "approval"),
        (lambda: AAPJobTemplateExecutorParameters(job_template_id=1), "aap_job_template"),
        (lambda: AAPWorkflowJobTemplateExecutorParameters(workflow_job_template_id=1), "aap_workflow_job_template"),
    ],
)
def test_credential_binding_field_is_available(
    factory: Callable[[], Any],
    label: str,
) -> None:
    base = factory()
    model = type(base).model_validate(
        {
            **base.model_dump(),
            "credential_bindings": [
                {
                    "credential_recipe_id": "acme.echo.api-token",
                    "credential_ref": "00000000-0000-0000-0000-000000000001",
                }
            ],
        }
    )

    assert model.credential_bindings is not None
    assert model.credential_bindings[0].credential_recipe_id == "acme.echo.api-token"
    assert str(model.credential_bindings[0].credential_ref) == "00000000-0000-0000-0000-000000000001"
