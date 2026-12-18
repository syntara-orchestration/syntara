from __future__ import annotations

from collections.abc import Mapping
from typing import Any, TypeVar
from uuid import UUID

from attrs import define as _attrs_define
from attrs import field as _attrs_field

T = TypeVar("T", bound="AAPWorkflowJobTemplateExecutorParametersExtraVarCredentials")


@_attrs_define
class AAPWorkflowJobTemplateExecutorParametersExtraVarCredentials:
    """Map of extra_vars variable name to Syntara credential UUID. At launch the variable's value is resolved from the
    credential, so stored inputs, API responses and audit events only ever show it redacted. A bound variable must not
    also carry a literal value in extra_vars.

    """

    additional_properties: dict[str, UUID] = _attrs_field(init=False, factory=dict)

    def to_dict(self) -> dict[str, Any]:
        field_dict: dict[str, Any] = {}
        for prop_name, prop in self.additional_properties.items():
            field_dict[prop_name] = str(prop)

        return field_dict

    @classmethod
    def from_dict(cls: type[T], src_dict: Mapping[str, Any]) -> T:
        d = dict(src_dict)
        aap_workflow_job_template_executor_parameters_extra_var_credentials = cls()

        additional_properties = {}
        for prop_name, prop_dict in d.items():
            additional_property = UUID(prop_dict)

            additional_properties[prop_name] = additional_property

        aap_workflow_job_template_executor_parameters_extra_var_credentials.additional_properties = (
            additional_properties
        )
        return aap_workflow_job_template_executor_parameters_extra_var_credentials

    @property
    def additional_keys(self) -> list[str]:
        return list(self.additional_properties.keys())

    def __getitem__(self, key: str) -> UUID:
        return self.additional_properties[key]

    def __setitem__(self, key: str, value: UUID) -> None:
        self.additional_properties[key] = value

    def __delitem__(self, key: str) -> None:
        del self.additional_properties[key]

    def __contains__(self, key: str) -> bool:
        return key in self.additional_properties
