"""Share the Subscribe trigger boundary with the Kafka workflow launcher."""

from __future__ import annotations

from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from syntara.metrics.dependencies import get_metrics_recorder
from syntara.metrics.kafka import kafka_size_bucket
from syntara.metrics.types import MetricType

if TYPE_CHECKING:
    from collections.abc import Iterator

    from syntara.eventstreams.adapters.kafka_metadata import KafkaTimestampType

_accepted: ContextVar[tuple[ExitStack, dict[str, str]] | None] = ContextVar("kafka_trigger_metric", default=None)


@contextmanager
def kafka_trigger(
    *, timestamp_ms: int | None, timestamp_type: KafkaTimestampType | None, size: int, transport: str, retry: bool
) -> Iterator[None]:
    """Measure record timestamp to handler entry and handler entry to workflow acceptance.

    The timestamp_type label distinguishes producer creation time from broker append time.
    Clock differences can affect record age. Omit timestamps ahead of the handler clock.
    """
    recorder = get_metrics_recorder()
    bucket = kafka_size_bucket(size)
    if timestamp_ms is not None and timestamp_ms >= 0 and not retry:
        age = datetime.now(UTC).timestamp() * 1000 - timestamp_ms
        if age >= 0:
            recorder.record(
                MetricType.KAFKA_CONSUME_DURATION,
                age,
                unit="ms",
                labels={
                    "size_bucket": bucket,
                    "transport": transport,
                    "timestamp_type": timestamp_type.value if timestamp_type is not None else "unknown",
                },
            )
    if retry:
        recorder.record(MetricType.KAFKA_RETRY, 1, unit="count", labels={"operation": "trigger", "phase": "admission"})
    labels = {"result": "not_started", "size_bucket": bucket}
    with ExitStack() as timer:
        timer.enter_context(recorder.time(MetricType.KAFKA_TRIGGER_DURATION, labels=labels))
        token = _accepted.set((timer, labels))
        try:
            yield
        finally:
            _accepted.reset(token)


def kafka_trigger_accepted() -> None:
    """End the handler timer at the workflow-start acknowledgment."""
    measurement = _accepted.get()
    if measurement is not None:
        timer, labels = measurement
        labels["result"] = "success"
        timer.close()
