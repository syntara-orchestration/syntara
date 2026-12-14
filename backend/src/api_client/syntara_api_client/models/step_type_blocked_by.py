from __future__ import annotations

from collections.abc import Mapping
from typing import Any, TypeVar

from attrs import define as _attrs_define
from attrs import field as _attrs_field

from ..types import UNSET, Unset

T = TypeVar("T", bound="StepTypeBlockedBy")


@_attrs_define
class StepTypeBlockedBy:
    """A step type the caller cannot author in the requested project.

    Attributes:
        kind (str):
        label (str):
        is_project_scoped (bool | Unset):  Default: False.
    """

    kind: str
    label: str
    is_project_scoped: bool | Unset = False
    additional_properties: dict[str, Any] = _attrs_field(init=False, factory=dict)

    def to_dict(self) -> dict[str, Any]:
        kind = self.kind

        label = self.label

        is_project_scoped = self.is_project_scoped

        field_dict: dict[str, Any] = {}
        field_dict.update(self.additional_properties)
        field_dict.update(
            {
                "kind": kind,
                "label": label,
            }
        )
        if is_project_scoped is not UNSET:
            field_dict["is_project_scoped"] = is_project_scoped

        return field_dict

    @classmethod
    def from_dict(cls: type[T], src_dict: Mapping[str, Any]) -> T:
        d = dict(src_dict)
        kind = d.pop("kind")

        label = d.pop("label")

        is_project_scoped = d.pop("is_project_scoped", UNSET)

        step_type_blocked_by = cls(
            kind=kind,
            label=label,
            is_project_scoped=is_project_scoped,
        )

        step_type_blocked_by.additional_properties = d
        return step_type_blocked_by

    @property
    def additional_keys(self) -> list[str]:
        return list(self.additional_properties.keys())

    def __getitem__(self, key: str) -> Any:
        return self.additional_properties[key]

    def __setitem__(self, key: str, value: Any) -> None:
        self.additional_properties[key] = value

    def __delitem__(self, key: str) -> None:
        del self.additional_properties[key]

    def __contains__(self, key: str) -> bool:
        return key in self.additional_properties
