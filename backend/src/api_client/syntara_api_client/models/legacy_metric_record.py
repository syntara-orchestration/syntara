from __future__ import annotations

import datetime
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any, TypeVar
from uuid import UUID

from attrs import define as _attrs_define
from dateutil.parser import isoparse

from ..models.legacy_metric_record_metric_type import LegacyMetricRecordMetricType
from ..types import UNSET, Unset

if TYPE_CHECKING:
    from ..models.legacy_metric_record_labels import LegacyMetricRecordLabels


T = TypeVar("T", bound="LegacyMetricRecord")


@_attrs_define
class LegacyMetricRecord:
    """A metric record using the original metric type values.

    Attributes:
        metric_type (LegacyMetricRecordMetricType):
        value (float):
        unit (str | Unset):  Default: ''.
        labels (LegacyMetricRecordLabels | Unset):
        id (UUID | Unset):
        created_at (datetime.datetime | Unset):
    """

    metric_type: LegacyMetricRecordMetricType
    value: float
    unit: str | Unset = ""
    labels: LegacyMetricRecordLabels | Unset = UNSET
    id: UUID | Unset = UNSET
    created_at: datetime.datetime | Unset = UNSET

    def to_dict(self) -> dict[str, Any]:
        metric_type = self.metric_type.value

        value = self.value

        unit = self.unit

        labels: dict[str, Any] | Unset = UNSET
        if not isinstance(self.labels, Unset):
            labels = self.labels.to_dict()

        id: str | Unset = UNSET
        if not isinstance(self.id, Unset):
            id = str(self.id)

        created_at: str | Unset = UNSET
        if not isinstance(self.created_at, Unset):
            created_at = self.created_at.isoformat()

        field_dict: dict[str, Any] = {}

        field_dict.update(
            {
                "metric_type": metric_type,
                "value": value,
            }
        )
        if unit is not UNSET:
            field_dict["unit"] = unit
        if labels is not UNSET:
            field_dict["labels"] = labels
        if id is not UNSET:
            field_dict["id"] = id
        if created_at is not UNSET:
            field_dict["created_at"] = created_at

        return field_dict

    @classmethod
    def from_dict(cls: type[T], src_dict: Mapping[str, Any]) -> T:
        from ..models.legacy_metric_record_labels import LegacyMetricRecordLabels

        d = dict(src_dict)
        metric_type = LegacyMetricRecordMetricType(d.pop("metric_type"))

        value = d.pop("value")

        unit = d.pop("unit", UNSET)

        _labels = d.pop("labels", UNSET)
        labels: LegacyMetricRecordLabels | Unset
        if isinstance(_labels, Unset):
            labels = UNSET
        else:
            labels = LegacyMetricRecordLabels.from_dict(_labels)

        _id = d.pop("id", UNSET)
        id: UUID | Unset
        if isinstance(_id, Unset):
            id = UNSET
        else:
            id = UUID(_id)

        _created_at = d.pop("created_at", UNSET)
        created_at: datetime.datetime | Unset
        if isinstance(_created_at, Unset):
            created_at = UNSET
        else:
            created_at = isoparse(_created_at)

        legacy_metric_record = cls(
            metric_type=metric_type,
            value=value,
            unit=unit,
            labels=labels,
            id=id,
            created_at=created_at,
        )

        return legacy_metric_record
