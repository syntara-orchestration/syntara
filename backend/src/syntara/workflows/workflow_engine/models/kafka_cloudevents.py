"""CloudEvents validation and frozen context for Kafka Publish."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from pydantic import UUID4, StrictStr, ValidationError, field_validator
from pydantic_core import PydanticCustomError
from rfc3339_validator import validate_rfc3339  # type: ignore[import-untyped]
from sqlmodel import SQLModel

from syntara.eventstreams.core.cloudevents import (
    CloudEventAttributes,
    validate_attribute_string,
)

if TYPE_CHECKING:
    from pydantic import JsonValue
    from pydantic_core import InitErrorDetails

    from syntara.workflows.workflow_engine.models.kafka_publish import KafkaEncodedValue, KafkaPublishHeader

KAFKA_CLOUDEVENTS_MANAGED_HEADERS = frozenset(
    {"ce_type", "ce_source", "ce_specversion", "ce_id", "ce_time", "content-type"}
)
KAFKA_CLOUDEVENTS_HEADER_COUNT = len(KAFKA_CLOUDEVENTS_MANAGED_HEADERS)
KAFKA_CLOUDEVENTS_ERROR_TYPE = "kafka_cloudevents"
_RESERVED_HEADERS = frozenset({"ce_data", "ce_datacontenttype", "ce_extensions"})
_HEADER_NAME = re.compile(r"ce_[a-z0-9]+")
_TEMPLATE = re.compile(r"\$\{[^}]+\}")
_ATTRIBUTE_MESSAGES = {
    "type": "Enter a non-empty CloudEvents event type without control characters",
    "source": "Enter a CloudEvents event source URI-reference or template",
    "subject": "Enter a non-empty CloudEvents subject",
    "dataschema": "Enter an absolute URI for the CloudEvents data schema",
}


def _error_details(path: tuple[str | int, ...], message: str) -> InitErrorDetails:
    return {"type": PydanticCustomError(KAFKA_CLOUDEVENTS_ERROR_TYPE, message), "loc": path, "input": None}


def cloudevents_validation_error(path: tuple[str | int, ...], message: str) -> ValidationError:
    """Retain a parameter location and a safe message without including its value."""
    return ValidationError.from_exception_data("KafkaPublishParameters", [_error_details(path, message)])


class KafkaPublishCloudEventContext(SQLModel):
    """Generated once by the workflow and persisted in Temporal activity inputs."""

    model_config = {"extra": "forbid", "frozen": True}
    id: UUID4
    time: StrictStr

    @field_validator("time")
    @classmethod
    def utc_timestamp(cls, value: str) -> str:
        """Require the UTC representation used for generated Publish events."""
        if not value.endswith("Z") or not validate_rfc3339(value):
            msg = "CloudEvents time must be an RFC 3339 UTC timestamp ending in Z"
            raise ValueError(msg)
        return value


def _attribute(value: str | None, *, source: bool, allow_templates: bool) -> str:
    name = "source" if source else "type"
    if not value:
        raise cloudevents_validation_error((f"ce_{name}",), _ATTRIBUTE_MESSAGES[name])
    try:
        validate_attribute_string(value)
    except ValueError:
        raise cloudevents_validation_error((f"ce_{name}",), _ATTRIBUTE_MESSAGES[name]) from None
    if allow_templates and _TEMPLATE.search(value):
        return "/" if source else "validation"
    return value


def _decoded_attribute(value: KafkaEncodedValue, index: int) -> str:
    try:
        return validate_attribute_string(value.decode().decode("utf-8", errors="strict"))
    except ValueError:
        msg = "CloudEvents attributes require valid UTF-8 text without control characters"
        raise cloudevents_validation_error(("headers", index, "value"), msg) from None


def _custom_attributes(headers: list[KafkaPublishHeader] | str, *, allow_templates: bool) -> dict[str, JsonValue]:
    if isinstance(headers, str):
        if allow_templates:
            return {}
        msg = "Header template must resolve to an ordered list"
        raise cloudevents_validation_error(("headers",), msg)
    attributes: dict[str, JsonValue] = {}
    seen: set[str] = set()
    for index, header in enumerate(headers):
        if allow_templates and _TEMPLATE.search(header.name):
            continue
        name = header.name.lower()
        if name in KAFKA_CLOUDEVENTS_MANAGED_HEADERS:
            msg = "This header is managed automatically in CloudEvents mode"
            raise cloudevents_validation_error(("headers", index, "name"), msg)
        if not name.startswith("ce_"):
            continue
        if _HEADER_NAME.fullmatch(header.name) is None or name in _RESERVED_HEADERS or name in seen:
            msg = "Use unique, supported CloudEvents attribute names with lowercase letters and digits"
            raise cloudevents_validation_error(("headers", index, "name"), msg)
        seen.add(name)
        if header.value is None:
            msg = "CloudEvents headers require non-null UTF-8 text values"
            raise cloudevents_validation_error(("headers", index, "value"), msg)
        if allow_templates and _TEMPLATE.search(header.value.value):
            continue
        attributes[name.removeprefix("ce_")] = _decoded_attribute(header.value, index)
    return attributes


def _attribute_path(name: str, headers: list[KafkaPublishHeader] | str) -> tuple[str | int, ...]:
    if name in {"type", "source"}:
        return (f"ce_{name}",)
    if isinstance(headers, list):
        for index, header in enumerate(headers):
            if header.name == f"ce_{name}":
                return ("headers", index, "value")
    return ("cloudevents_mode",)


def validate_publish_cloudevents(
    event_type: str | None,
    source: str | None,
    headers: list[KafkaPublishHeader] | str,
    *,
    allow_templates: bool = False,
    context: KafkaPublishCloudEventContext | None = None,
) -> CloudEventAttributes:
    """Validate literal fields at design time and the full resolved event at runtime."""
    attributes: dict[str, JsonValue] = {
        "specversion": "1.0",
        "id": str(context.id) if context else "validation",
        "type": _attribute(event_type, source=False, allow_templates=allow_templates),
        "source": _attribute(source, source=True, allow_templates=allow_templates),
        "datacontenttype": "application/json",
        **_custom_attributes(headers, allow_templates=allow_templates),
    }
    if context is not None:
        attributes["time"] = context.time
    try:
        return CloudEventAttributes.model_validate(
            {
                **{name: value for name, value in attributes.items() if name in CloudEventAttributes.model_fields},
                "extensions": {
                    name: value for name, value in attributes.items() if name not in CloudEventAttributes.model_fields
                },
            }
        )
    except ValidationError as exc:
        error = ValidationError.from_exception_data(
            "KafkaPublishParameters",
            [
                _error_details(
                    _attribute_path(str(error["loc"][0]), headers),
                    _ATTRIBUTE_MESSAGES.get(str(error["loc"][0]), "CloudEvents attributes are invalid"),
                )
                for error in exc.errors(include_input=False, include_context=False)
            ],
        )
        raise error from None
