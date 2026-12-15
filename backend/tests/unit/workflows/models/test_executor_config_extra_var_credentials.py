"""Tests for extra_var_credentials on AAP executor configs.

Covers the credential-backed mapping from extra_vars variable name to a
Syntara credential: acceptance, rejection rules, and round-trips through
both AAP node types.
"""

from collections.abc import Callable
from typing import Any, cast

import pytest
from pydantic import ValidationError

from syntara.workflow_core.models import (
    AAPJobTemplateExecutorParameters,
    AAPWorkflowJobTemplateExecutorParameters,
)

CRED_A = "550e8400-e29b-41d4-a716-446655440000"
CRED_B = "550e8400-e29b-41d4-a716-446655440001"


def _job_template_bindings(value: dict[str, str]) -> dict[str, Any]:
    return {"job_template_id": 8, "extra_var_credentials": value}


def _workflow_job_template_bindings(value: dict[str, str]) -> dict[str, Any]:
    return {"workflow_job_template_id": 8, "extra_var_credentials": value}


@pytest.mark.parametrize(
    ("factory", "label"),
    [
        (
            lambda v: AAPJobTemplateExecutorParameters.model_validate(_job_template_bindings(v)),
            "aap_job_template",
        ),
        (
            lambda v: AAPWorkflowJobTemplateExecutorParameters.model_validate(_workflow_job_template_bindings(v)),
            "aap_workflow_job_template",
        ),
    ],
)
class TestExtraVarCredentialsAcceptance:
    """Both AAP executor configs accept the binding map."""

    def test_accepts_mapping_of_variable_to_credential(
        self,
        factory: Callable[[dict[str, str]], Any],
        label: str,
    ) -> None:
        _ = label
        config = factory({"var2": CRED_A})
        assert config.extra_var_credentials == {"var2": CRED_A}

    def test_defaults_to_empty_mapping(self, factory: Callable[[dict[str, str]], Any], label: str) -> None:
        _ = factory
        config_obj: AAPJobTemplateExecutorParameters | AAPWorkflowJobTemplateExecutorParameters
        if label == "aap_job_template":
            config_obj = AAPJobTemplateExecutorParameters(job_template_id=8)
        else:
            config_obj = AAPWorkflowJobTemplateExecutorParameters(workflow_job_template_id=8)
        assert config_obj.extra_var_credentials == {}

    def test_round_trips_through_model_dump(self, factory: Callable[[dict[str, str]], Any], label: str) -> None:
        _ = label
        config = factory({"var2": CRED_A, "other": CRED_B})
        dumped = config.model_dump()
        assert dumped["extra_var_credentials"] == {"var2": CRED_A, "other": CRED_B}
        restored = type(config).model_validate(dumped)
        assert restored.extra_var_credentials == {"var2": CRED_A, "other": CRED_B}


class TestExtraVarCredentialsValidation:
    """Value format and extra_vars collision rules."""

    def test_accepts_template_expression_value(self) -> None:
        config = AAPJobTemplateExecutorParameters.model_validate(
            _job_template_bindings({"var2": "${trigger.credential_id}"})
        )
        assert config.extra_var_credentials["var2"] == "${trigger.credential_id}"

    def test_rejects_non_uuid_non_template_value(self) -> None:
        payload = _job_template_bindings({"var2": "not-a-uuid"})
        with pytest.raises(ValidationError, match="extra_var_credentials"):
            AAPJobTemplateExecutorParameters.model_validate(payload)

    def test_rejects_bound_key_colliding_with_extra_vars_literal(self) -> None:
        with pytest.raises(ValidationError):
            AAPJobTemplateExecutorParameters.model_validate(
                {
                    "job_template_id": 8,
                    "extra_vars": {"var2": "literal-value"},
                    "extra_var_credentials": {"var2": CRED_A},
                }
            )

    def test_allows_disjoint_extra_vars_and_bindings(self) -> None:
        config = AAPJobTemplateExecutorParameters.model_validate(
            {
                "job_template_id": 8,
                "extra_vars": {"other_var": "plain"},
                "extra_var_credentials": {"var2": CRED_A},
            }
        )
        assert config.extra_vars == {"other_var": "plain"}
        assert config.extra_var_credentials == {"var2": CRED_A}


class TestExtraVarCredentialsEdgeCases:
    """Degenerate shapes must fail cleanly and never leak through validators."""

    def test_rejects_empty_variable_name(self) -> None:
        payload = _job_template_bindings({"": CRED_A})
        with pytest.raises(ValidationError):
            AAPJobTemplateExecutorParameters.model_validate(payload)

    def test_whole_field_template_string_bypasses_binding_validation(self) -> None:
        config = AAPJobTemplateExecutorParameters.model_validate(
            {"job_template_id": 8, "extra_var_credentials": "${x}"}
        )
        assert cast("object", config.extra_var_credentials) == "${x}"

    def test_extra_vars_template_string_skips_overlap_check(self) -> None:
        config = AAPJobTemplateExecutorParameters.model_validate(
            {
                "job_template_id": 8,
                "extra_vars": "${x}",
                "extra_var_credentials": {"x": CRED_A},
            }
        )
        assert config.extra_var_credentials == {"x": CRED_A}
