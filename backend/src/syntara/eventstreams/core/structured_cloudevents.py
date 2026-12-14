"""Decode a single structured CloudEvents JSON object into the shared contract."""

import base64
import binascii

from pydantic import JsonValue

from syntara.eventstreams.core.cloudevents import CloudEventAttributes, normalize_cloudevents
from syntara.eventstreams.core.results import EventDecodeFailure, EventFailureCode


def decode_structured_cloudevents(
    value: JsonValue,
) -> tuple[JsonValue | bytes, CloudEventAttributes] | EventDecodeFailure:
    """Extract data without reparsing JSON strings or merging transport headers."""
    if not isinstance(value, dict) or ("data" in value and "data_base64" in value):
        return EventDecodeFailure(code=EventFailureCode.malformed_cloudevents)
    attributes = normalize_cloudevents(
        {name: item for name, item in value.items() if name not in {"data", "data_base64"}}
    )
    if isinstance(attributes, EventDecodeFailure):
        return attributes
    if "data_base64" not in value:
        return value.get("data"), attributes
    data = _decode_base64(value["data_base64"], attributes.datacontenttype)
    return data if isinstance(data, EventDecodeFailure) else (data, attributes)


def _decode_base64(encoded: JsonValue, content_type: str | None) -> bytes | EventDecodeFailure:
    if not isinstance(encoded, str) or content_type is None:
        return EventDecodeFailure(code=EventFailureCode.unsupported_cloudevents_data)
    try:
        data = base64.b64decode(encoded, validate=True)
        if base64.b64encode(data).decode("ascii") == encoded:
            return data
    except (ValueError, binascii.Error):
        pass
    return EventDecodeFailure(code=EventFailureCode.malformed_cloudevents)
