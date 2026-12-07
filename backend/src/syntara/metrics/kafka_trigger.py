"""Subscribe observations at the real worker, acceptance and commit boundaries."""

from __future__ import annotations

from contextlib import contextmanager, suppress
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime
from time import perf_counter
from typing import TYPE_CHECKING

import structlog

from syntara.metrics.dependencies import get_metrics_recorder
from syntara.metrics.kafka import kafka_size_bucket
from syntara.metrics.types import MetricType

if TYPE_CHECKING:
    from collections.abc import Iterator

    from syntara.eventstreams.adapters.kafka_metadata import KafkaTimestampType
    from syntara.eventstreams.core.deduplication import DeliveryIdentity

logger = structlog.stdlib.get_logger(__name__)


@dataclass
class _LegacyObservation:
    bucket: str
    started: float = field(default_factory=lambda: perf_counter())
    accepted: bool = False


@dataclass
class _Observation:
    labels: dict[str, str]
    timestamp_ms: int | None
    received_at: datetime | None
    started_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    started: float = field(default_factory=lambda: perf_counter())
    outcome: str = "held"
    accepted: bool = False


_current: ContextVar[_Observation | None] = ContextVar("kafka_subscribe_observation", default=None)
_legacy: ContextVar[_LegacyObservation | None] = ContextVar("kafka_trigger_metric", default=None)


def kafka_perf_enabled() -> bool:
    """Use the worker's existing perf-test epoch, without settings I/O per record."""
    try:
        return get_metrics_recorder().kafka_observation_active
    except Exception:  # noqa: BLE001 - recorder discovery must not affect processing
        return False


def kafka_receipt_at() -> datetime | None:
    """Retain telemetry across a detached handoff without changing its input."""
    current = _current.get()
    return current.received_at if current is not None else None


def _record(metric: MetricType, value: float, labels: dict[str, str], *, unit: str = "ms") -> None:
    """Observability failures must never alter admission or offset eligibility."""
    try:
        get_metrics_recorder().record(metric, value, unit=unit, labels=dict(labels))
    except Exception:  # noqa: BLE001 - metrics are best effort
        with suppress(Exception):
            logger.debug("kafka_subscribe_observation_failed", metric_type=metric.value)


def _correlation(identity: DeliveryIdentity | None) -> dict[str, str]:
    """Keep record identifiers in bounded raw captures, never Prometheus labels."""
    if identity is None:
        return {}
    return {
        "execution_id": str(identity.execution_id),
        "workflow_id": str(identity.workflow_id),
        "kafka_partition": str(identity.record.partition),
        "kafka_offset": str(identity.record.offset),
    }


@contextmanager
def kafka_stage(phase: str, *, labels: dict[str, str] | None = None) -> Iterator[dict[str, str]]:
    """Time one operation, including failed/cancelled attempts.

    The caller may refine ``result`` before leaving. Context-local correlation is
    copied so overlapping partitions cannot mix measurements. Commit and poll
    operations supply their own non-content raw labels outside a record context.
    """
    if not kafka_perf_enabled():
        yield {}
        return
    current = _current.get()
    values = {**(current.labels if current is not None else {}), **(labels or {}), "phase": phase, "result": "error"}
    started = perf_counter()
    succeeded = False
    try:
        yield values
        succeeded = True
    finally:
        if succeeded and values["result"] == "error":
            values["result"] = "success"
        _record(MetricType.KAFKA_SUBSCRIBE_STAGE_DURATION, (perf_counter() - started) * 1000, values)


def kafka_trigger_outcome(outcome: str, *, redelivery: bool = False, reason: str | None = None) -> None:
    """Classify local outcomes without assigning them workflow-start latency."""
    current = _current.get()
    if current is not None:
        current.outcome = outcome
        if reason is not None:
            current.labels["error_code"] = reason
        if redelivery:
            current.labels["delivery_kind"] = "redelivery"


@contextmanager
def kafka_trigger(
    *,
    timestamp_ms: int | None,
    timestamp_type: KafkaTimestampType | None,
    size: int,
    transport: str,
    retry: bool,
    received_at: datetime | None = None,
    identity: DeliveryIdentity | None = None,
    inspection: bool = False,
    legacy: bool = True,
) -> Iterator[None]:
    """Preserve existing trigger metrics; enable new observations only in perf mode."""
    with _legacy_trigger(
        timestamp_ms=timestamp_ms,
        timestamp_type=timestamp_type,
        size=size,
        transport=transport,
        retry=retry,
        enabled=legacy and not inspection,
    ):
        if not kafka_perf_enabled():
            yield
            return
        with _subscribe_trigger(
            timestamp_ms=timestamp_ms,
            timestamp_type=timestamp_type,
            size=size,
            transport=transport,
            retry=retry,
            received_at=received_at,
            identity=identity,
            inspection=inspection,
        ):
            yield


@contextmanager
def _legacy_trigger(
    *,
    timestamp_ms: int | None,
    timestamp_type: KafkaTimestampType | None,
    size: int,
    transport: str,
    retry: bool,
    enabled: bool,
) -> Iterator[None]:
    """Keep the pre-existing metrics, labels and acceptance boundary in all modes."""
    if not enabled:
        yield
        return
    bucket = kafka_size_bucket(size)
    if timestamp_ms is not None and timestamp_ms >= 0 and not retry:
        age = datetime.now(UTC).timestamp() * 1000 - timestamp_ms
        if age >= 0:
            _record(
                MetricType.KAFKA_CONSUME_DURATION,
                age,
                {
                    "size_bucket": bucket,
                    "transport": transport,
                    "timestamp_type": timestamp_type.value if timestamp_type is not None else "unknown",
                },
            )
    if retry:
        _record(MetricType.KAFKA_RETRY, 1, {"operation": "trigger", "phase": "admission"}, unit="count")
    current = _LegacyObservation(bucket)
    token = _legacy.set(current)
    try:
        yield
    finally:
        try:
            if not current.accepted:
                _record(
                    MetricType.KAFKA_TRIGGER_DURATION,
                    (perf_counter() - current.started) * 1000,
                    {"result": "not_started", "size_bucket": bucket},
                )
        finally:
            _legacy.reset(token)


@contextmanager
def _subscribe_trigger(
    *,
    timestamp_ms: int | None,
    timestamp_type: KafkaTimestampType | None,
    size: int,
    transport: str,
    retry: bool,
    received_at: datetime | None = None,
    identity: DeliveryIdentity | None = None,
    inspection: bool = False,
) -> Iterator[None]:
    """Capture handler entry; only confirmed acceptance ends handoff latency.

    Kafka CreateTime remains producer age. Only LogAppendTime can qualify the
    broker-arrival target, with independently verified clock synchronization.
    Recovery confirmations are labelled separately from new workflow starts.
    """
    labels = {
        "size_bucket": kafka_size_bucket(size),
        "transport": transport,
        "timestamp_type": timestamp_type.value if timestamp_type is not None else "unknown",
        "delivery_kind": "new",
        "attempt": "retry" if retry else "first",
        "path": "inspection" if inspection else "processing",
        **_correlation(identity),
        **({"metrics_received_at": received_at.isoformat()} if received_at is not None else {}),
    }
    current = _Observation(labels, timestamp_ms, received_at)
    token = _current.set(current)
    if retry:
        _record(
            MetricType.KAFKA_SUBSCRIBE_STATUS, 1, {**labels, "phase": "admission", "outcome": "retry"}, unit="count"
        )
    if received_at is not None and not inspection:
        queue_age = (current.started_at - received_at).total_seconds() * 1000
        if queue_age >= 0:
            _record(MetricType.KAFKA_SUBSCRIBE_LATENCY, queue_age, {**labels, "phase": "receipt_to_handler"})
        if timestamp_ms is not None and timestamp_ms >= 0:
            consume_age = received_at.timestamp() * 1000 - timestamp_ms
            if consume_age >= 0:
                _record(MetricType.KAFKA_SUBSCRIBE_LATENCY, consume_age, {**labels, "phase": "record_to_receipt"})
    try:
        yield
    finally:
        try:
            _record_resolution(current, inspection=inspection)
        finally:
            _current.reset(token)


def _record_resolution(current: _Observation, *, inspection: bool) -> None:
    labels = current.labels
    if not current.accepted and not inspection:
        elapsed = (perf_counter() - current.started) * 1000
        if current.outcome == "redelivery" and current.received_at is not None:
            resolution = (current.started_at - current.received_at).total_seconds() * 1000 + elapsed
            if resolution >= 0:
                _record(
                    MetricType.KAFKA_SUBSCRIBE_LATENCY,
                    resolution,
                    {**labels, "phase": "receipt_to_resolution", "result": "success"},
                )
    _record(
        MetricType.KAFKA_SUBSCRIBE_STATUS, 1, {**labels, "phase": "record", "outcome": current.outcome}, unit="count"
    )


def kafka_record_received(identity: DeliveryIdentity, received_at: datetime | None) -> None:
    """Count fetched records before queuing; retries retain the same broker identity."""
    if received_at is not None and kafka_perf_enabled():
        _record(
            MetricType.KAFKA_SUBSCRIBE_STATUS,
            1,
            {**_correlation(identity), "phase": "consumer_receipt", "metrics_received_at": received_at.isoformat()},
            unit="count",
        )


def kafka_trigger_accepted(*, recovered: bool = False, temporal_run_id: str | None = None) -> None:
    """Observe confirmed Temporal acceptance before normal Execution persistence."""
    legacy = _legacy.get()
    if legacy is not None and not legacy.accepted and not recovered:
        legacy.accepted = True
        _record(
            MetricType.KAFKA_TRIGGER_DURATION,
            (perf_counter() - legacy.started) * 1000,
            {"result": "success", "size_bucket": legacy.bucket},
        )
    current = _current.get()
    if current is None or current.accepted:
        return
    if recovered:
        current.labels["delivery_kind"] = "redelivery"
    if temporal_run_id is not None:
        current.labels["temporal_run_id"] = temporal_run_id
    current.accepted = True
    current.outcome = "accepted"
    elapsed = (perf_counter() - current.started) * 1000
    labels = {**current.labels, "result": "success"}
    _record(
        MetricType.KAFKA_SUBSCRIBE_STATUS,
        1,
        {**labels, "phase": "temporal_acceptance", "outcome": "accepted"},
        unit="count",
    )
    for phase, boundary in (
        ("receipt_to_acceptance", current.received_at.timestamp() * 1000 if current.received_at is not None else None),
        ("record_to_acceptance", current.timestamp_ms),
    ):
        if boundary is None or boundary < 0:
            _record(
                MetricType.KAFKA_SUBSCRIBE_STATUS,
                1,
                {**labels, "phase": phase, "outcome": "missing_timestamp"},
                unit="count",
            )
            continue
        age = current.started_at.timestamp() * 1000 - boundary + elapsed
        if age < 0:
            _record(
                MetricType.KAFKA_SUBSCRIBE_STATUS,
                1,
                {**labels, "phase": phase, "outcome": "invalid_clock"},
                unit="count",
            )
            continue
        _record(MetricType.KAFKA_SUBSCRIBE_LATENCY, age, {**labels, "phase": phase})
