"""Kafka Publish parameters shared by validation and execution.

This module deliberately has no Kafka client dependency: workflow definitions
and the deterministic workflow sandbox only need the message contract.
"""

import base64
import binascii
import json
import re
from typing import Any, Literal
from uuid import UUID

from pydantic import Field, StrictBool, StrictStr, field_validator, model_validator
from sqlmodel import SQLModel

from syntara.workflow_core.utils.namespace_resolver import TEMPLATE_PATTERN
from syntara.workflow_runtime.engines.models.kafka_cloudevents import (
    KafkaPublishCloudEventContext,
    cloudevents_validation_error,
    validate_publish_cloudevents,
)

KAFKA_PUBLISH_MAX_RECORD_BYTES = 1_048_576
KAFKA_PUBLISH_MAX_HEADERS = 128
KAFKA_PUBLISH_BUDGET_SECONDS = 180
KAFKA_PUBLISH_HEARTBEAT_SECONDS = 2
KAFKA_PUBLISH_HEARTBEAT_TIMEOUT_SECONDS = 10
KAFKA_PUBLISH_IDLE_SECONDS = 300
KAFKA_PUBLISH_REQUEST_TIMEOUT_MS = 10_000

_TOPIC = re.compile(r"^[a-zA-Z0-9._-]{1,249}$")
_UUID_PATTERN = r"^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"


class KafkaEncodedValue(SQLModel):
    """Explicit text or binary representation; empty bytes remain distinct from null."""

    model_config = {"extra": "forbid"}
    encoding: Literal["utf-8", "base64"]
    value: StrictStr

    def decode(self) -> bytes:
        """Validate and decode without repairing or guessing an encoding."""
        if self.encoding == "utf-8":
            return self.value.encode("utf-8")
        try:
            return base64.b64decode(self.value, validate=True)
        except (binascii.Error, ValueError) as exc:
            msg = "Kafka binary values must use valid standard Base64"
            raise ValueError(msg) from exc


class KafkaPublishHeader(SQLModel):
    """One ordered header; duplicate names and null values are intentional."""

    model_config = {"extra": "forbid"}
    name: StrictStr
    value: KafkaEncodedValue | None


class KafkaPublishParameters(SQLModel):
    """Fixed destination and a templated JSON message, with no producer overrides."""

    model_config = {"extra": "forbid"}
    integration_id: StrictStr = Field(pattern=_UUID_PATTERN)
    credential_id: StrictStr = Field(pattern=_UUID_PATTERN, description="Required runtime Kafka credential reference")
    topic: StrictStr = Field(
        min_length=1, max_length=249, pattern=r"^[a-zA-Z0-9._-]+$", json_schema_extra={"not": {"enum": [".", ".."]}}
    )
    payload: Any = Field(..., description="Required JSON value; explicit null publishes JSON null, not a tombstone")
    key: KafkaEncodedValue | None = None
    headers: list[KafkaPublishHeader] | StrictStr = Field(default_factory=list)
    cloudevents_mode: StrictBool = Field(default=False, description="Automatically add binary-mode CloudEvents headers")
    ce_type: StrictStr | None = Field(
        default=None, min_length=1, description="Required event type when CloudEvents mode is enabled"
    )
    ce_source: StrictStr | None = Field(
        default=None, min_length=1, description="Required event source URI-reference in CloudEvents mode"
    )

    @model_validator(mode="after")
    def cloudevents_configuration(self) -> "KafkaPublishParameters":
        """Keep templates editable while validating known CloudEvents attributes."""
        if self.cloudevents_mode:
            validate_publish_cloudevents(self.ce_type, self.ce_source, self.headers, allow_templates=True)
        elif self.ce_type is not None or self.ce_source is not None:
            msg = "Enable CloudEvents mode to configure event type and source"
            raise cloudevents_validation_error(("cloudevents_mode",), msg)
        return self

    @field_validator("integration_id", "credential_id")
    @classmethod
    def fixed_reference(cls, value: str) -> str:
        """Reject templated references chosen by workflow data."""
        UUID(value)
        return value

    @field_validator("topic")
    @classmethod
    def fixed_topic(cls, value: str) -> str:
        """Match Subscribe's Kafka naming rules and reject templated destinations."""
        if not _TOPIC.fullmatch(value) or value in {".", ".."}:
            msg = "topic must be one literal Kafka topic name"
            raise ValueError(msg)
        return value

    @field_validator("headers")
    @classmethod
    def header_template(cls, value: list[KafkaPublishHeader] | str) -> list[KafkaPublishHeader] | str:
        """Only a full-value template may stand in for the ordered header list."""
        if isinstance(value, str) and TEMPLATE_PATTERN.fullmatch(value) is None:
            msg = "headers must be an ordered list or a full-value template"
            raise ValueError(msg)
        return value


def _check_json(value: Any) -> None:  # noqa: ANN401
    """Reject implicit Python conversions, including non-string object keys."""
    if value is None or isinstance(value, (str, bool, int, float)):
        return
    if isinstance(value, list):
        for item in value:
            _check_json(item)
        return
    if isinstance(value, dict) and all(isinstance(key, str) for key in value):
        for item in value.values():
            _check_json(item)
        return
    msg = "Payload must be a valid JSON value"
    raise TypeError(msg)


def encode_publish_message(
    parameters: KafkaPublishParameters,
    *,
    cloudevents: KafkaPublishCloudEventContext | None = None,
) -> tuple[bytes, bytes | None, list[tuple[str, bytes | None]]]:
    """Encode resolved data once, preserving JSON/native and Kafka byte semantics."""
    _check_json(parameters.payload)
    value = json.dumps(
        parameters.payload, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    if isinstance(parameters.headers, str):
        msg = "Header template must resolve to an ordered list"
        raise TypeError(msg)
    if len(parameters.headers) > KAFKA_PUBLISH_MAX_HEADERS:
        msg = "Kafka Publish supports at most 128 header entries"
        raise ValueError(msg)
    headers: list[tuple[str, bytes | None]] = []
    for header in parameters.headers:
        header.name.encode("utf-8")
        headers.append((header.name, header.value.decode() if header.value is not None else None))
    if parameters.cloudevents_mode:
        if cloudevents is None:
            msg = "CloudEvents generated attributes must be frozen before publishing"
            raise ValueError(msg)
        attributes = validate_publish_cloudevents(
            parameters.ce_type, parameters.ce_source, parameters.headers, context=cloudevents
        )
        headers.extend(
            [
                ("ce_type", attributes.type.encode("utf-8")),
                ("ce_source", attributes.source.encode("utf-8")),
                ("ce_specversion", b"1.0"),
                ("ce_id", str(cloudevents.id).encode("utf-8")),
                ("ce_time", cloudevents.time.encode("utf-8")),
                ("content-type", b"application/json"),
            ]
        )
    return value, parameters.key.decode() if parameters.key is not None else None, headers
