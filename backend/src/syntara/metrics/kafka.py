"""Bounded label values shared by Kafka Publish and Subscribe instrumentation."""

from __future__ import annotations

from syntara.metrics.types import METRIC_CATEGORIES, MetricsCategoryType, MetricType

KAFKA_METRIC_TYPES = frozenset(METRIC_CATEGORIES[MetricsCategoryType.KAFKA])
KAFKA_PERF_METRIC_TYPES = frozenset(
    {MetricType.KAFKA_SUBSCRIBE_STAGE_DURATION, MetricType.KAFKA_SUBSCRIBE_LATENCY, MetricType.KAFKA_SUBSCRIBE_STATUS}
)

_SASL_MODES = {"PLAIN", "SCRAM-SHA-256", "SCRAM-SHA-512"}
_SIZE_BUCKETS = ((4096, "small"), (262_144, "typical"), (1_048_576, "large"))
_ERROR_CLASSES = {
    "kafka_message_too_large": "oversized",
    "kafka_arguments_too_large": "oversized",
    "kafka_invalid_message": "rejected",
    "kafka_invalid_reference": "rejected",
    "kafka_connection_settings_changed": "rejected",
    "kafka_topic_not_found": "unavailable",
    "kafka_metadata_unavailable": "unavailable",
    "kafka_capacity_unavailable": "unavailable",
    "kafka_authentication_failed": "authentication",
    "kafka_authorization_failed": "authorization",
    "kafka_timeout": "timeout",
    "kafka_cancelled": "cancelled",
    "kafka_connection_failed": "connection",
}


def kafka_transport(protocol: str, mechanism: str | None = None, *, custom_ca: bool = False, mtls: bool = False) -> str:
    """Return a finite connection profile label."""
    if protocol == "SASL_SSL" and mechanism in _SASL_MODES:
        return f"sasl_ssl_{mechanism.lower().replace('-', '_')}"
    if protocol == "SSL":
        if mtls:
            return "ssl_mtls"
        return "ssl_ca" if custom_ca else "ssl_system"
    if protocol == "PLAINTEXT":
        return "plaintext"
    return "unknown"


def kafka_size_bucket(size: int) -> str:
    """Bucket bytes without introducing a label for an individual record size."""
    return next((name for limit, name in _SIZE_BUCKETS if size <= limit), "oversized")


def kafka_error_class(code: str) -> str:
    """Map internal codes to the allowed Publish outcome labels."""
    if code.startswith("kafka_mtls_"):
        return "connection"
    return _ERROR_CLASSES.get(code, "other")
