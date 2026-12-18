"""Compare credential authorization at the Kafka step binding boundary."""

from collections import Counter
from typing import Any


def kafka_bindings(definition: dict[str, Any]) -> list[tuple[str, ...]]:
    """Include step identity, operation and every destination/security reference."""
    return [
        (
            collection,
            str(node.get("id", "")),
            node["type"],
            str(parameters.get("integration_id", "")),
            str(parameters.get("topic", "")),
            str(parameters["credential_id"]),
        )
        for collection in ("triggers", "nodes")
        for node in definition.get(collection, [])
        if node.get("type") in {"event_subscribe_trigger", "kafka_publish"}
        if (parameters := node.get("parameters", {})).get("credential_id")
    ]


def changed_kafka_credentials(definition: dict[str, Any], previous: dict[str, Any] | None) -> set[str]:
    """Missing/duplicate step identities never inherit an authorization exemption."""
    previous_bindings = kafka_bindings(previous or {})
    before = Counter(previous_bindings)
    previous_identities = Counter(binding[:2] for binding in previous_bindings)
    current = kafka_bindings(definition)
    identities = Counter(binding[:2] for binding in current)
    return {
        binding[-1]
        for binding in current
        if not binding[1]
        or identities[binding[:2]] != 1
        or previous_identities[binding[:2]] != 1
        or before[binding] != 1
    }
