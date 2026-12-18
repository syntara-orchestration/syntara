"""Tests for extra_var_credentials on AAP executor configs.

Covers the credential-backed mapping from extra_vars variable name to a
Syntara credential: acceptance, rejection rules, and round-trips through
both AAP node types.
"""

from collections.abc import Callable
from typing import Any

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

    def test_rejects_template_expression_value(self) -> None:
        """Bindings are literal credential IDs so the save-time credential:use check sees them."""
        payload = _job_template_bindings({"var2": "${trigger.credential_id}"})
        with pytest.raises(ValidationError, match="extra_var_credentials"):
            AAPJobTemplateExecutorParameters.model_validate(payload)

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

    def test_rejects_whole_field_template_string(self) -> None:
        """A templated binding map would let the runtime pick credentials no save-time check saw."""
        with pytest.raises(ValidationError, match="extra_var_credentials"):
            AAPJobTemplateExecutorParameters.model_validate({"job_template_id": 8, "extra_var_credentials": "${x}"})

    def test_extra_vars_template_string_skips_overlap_check(self) -> None:
        config = AAPJobTemplateExecutorParameters.model_validate(
            {
                "job_template_id": 8,
                "extra_vars": "${x}",
                "extra_var_credentials": {"x": CRED_A},
            }
        )
        assert config.extra_var_credentials == {"x": CRED_A}


_BOTH_NODE_TYPES = pytest.mark.parametrize(
    "build",
    [
        pytest.param(_job_template_bindings, id="aap_job_template"),
        pytest.param(_workflow_job_template_bindings, id="aap_workflow_job_template"),
    ],
)
_MODEL_BY_BUILDER: dict[Callable[[Any], dict[str, Any]], type[Any]] = {
    _job_template_bindings: AAPJobTemplateExecutorParameters,
    _workflow_job_template_bindings: AAPWorkflowJobTemplateExecutorParameters,
}


class TestExtraVarCredentialsRejectedShapes:
    """Both node types reject names and values that could not be honored safely."""

    @_BOTH_NODE_TYPES
    @pytest.mark.parametrize("var_name", [" var2 ", "var2 ", " var2", "", "   ", "\tvar2"])
    def test_rejects_blank_or_padded_variable_name(self, build: Callable[[Any], dict[str, Any]], var_name: str) -> None:
        """A padded name would bind the secret to a variable the playbook never reads."""
        params = build({var_name: CRED_A})
        with pytest.raises(ValidationError, match="extra_var_credentials"):
            _MODEL_BY_BUILDER[build].model_validate(params)

    @_BOTH_NODE_TYPES
    def test_rejects_padded_name_alongside_literal_for_trimmed_name(
        self, build: Callable[[Any], dict[str, Any]]
    ) -> None:
        payload = build({" var2 ": CRED_A})
        payload["extra_vars"] = {"var2": "plaintext"}
        with pytest.raises(ValidationError, match="extra_var_credentials"):
            _MODEL_BY_BUILDER[build].model_validate(payload)

    @_BOTH_NODE_TYPES
    @pytest.mark.parametrize(
        "credential_id",
        [
            "${trigger.credential_id}",
            "prefix-${step_1.id}",
            "not-a-uuid",
            "550E8400-E29B-41D4-A716-446655440000",
            "550e8400e29b41d4a716446655440000",
        ],
    )
    def test_rejects_non_literal_or_non_canonical_value(
        self, build: Callable[[Any], dict[str, Any]], credential_id: str
    ) -> None:
        params = build({"var2": credential_id})
        with pytest.raises(ValidationError, match="extra_var_credentials"):
            _MODEL_BY_BUILDER[build].model_validate(params)

    @_BOTH_NODE_TYPES
    def test_rejects_whole_field_template_string(self, build: Callable[[Any], dict[str, Any]]) -> None:
        params = build("${trigger.bindings}")
        with pytest.raises(ValidationError, match="extra_var_credentials"):
            _MODEL_BY_BUILDER[build].model_validate(params)
