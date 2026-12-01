"""Regression checks for shared Kafka observation resets."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from prometheus_client import CollectorRegistry
from redis.exceptions import RedisError

from syntara.metrics import kafka_observations
from syntara.metrics.kafka_observations import (
    KafkaObservationCollector,
    KafkaObservationStream,
    KafkaObservationWindow,
    KafkaObservationWriter,
)
from syntara.metrics.recorder import MetricsRecorder
from syntara.metrics.types import MetricRecord, MetricType


@pytest.mark.asyncio
async def test_failed_kafka_reset_cannot_rehydrate_old_samples(monkeypatch: pytest.MonkeyPatch) -> None:
    """A Redis outage leaves Kafka collection unavailable until a successful reset."""
    collector = KafkaObservationCollector()
    recorder = MetricsRecorder(prometheus_registry=CollectorRegistry())
    recorder.record(MetricType.KAFKA_PUBLISH_SEND_DURATION, 12, unit="ms")
    open_stream = AsyncMock(side_effect=[RedisError("test failure"), "new", "new"])
    read_stream = AsyncMock(return_value=("new", 0, []))
    monkeypatch.setattr(collector._stream, "open", open_stream)
    monkeypatch.setattr(collector._stream, "read", read_stream)

    assert await collector.reset(recorder) is False
    assert await collector.collect(recorder) == (False, 0)
    read_stream.assert_not_awaited()
    assert recorder.store.count() == 0

    assert await collector.reset(recorder) is True
    assert await collector.collect(recorder) == (True, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("skew", [-timedelta(hours=2), timedelta(hours=2)])
async def test_worker_reset_uses_generation_and_shared_time(monkeypatch: pytest.MonkeyPatch, skew: timedelta) -> None:
    """Discard buffered observations and normalize new timestamps for either direction of skew."""
    writer = KafkaObservationWriter()
    metric_type = MetricType.KAFKA_PUBLISH_SEND_DURATION
    reset_time = datetime(2026, 6, 1, tzinfo=UTC)
    old_window = KafkaObservationWindow("old", reset_time - timedelta(seconds=1), 11.0)
    new_window = KafkaObservationWindow("new", reset_time, 12.0)
    monkeypatch.setattr(kafka_observations, "monotonic", lambda: 12.125)
    monkeypatch.setattr(writer._stream, "current_window", AsyncMock(side_effect=[old_window, new_window]))
    acknowledge = AsyncMock(return_value=True)
    publish = AsyncMock(return_value=True)
    monkeypatch.setattr(writer._stream, "acknowledge", acknowledge)
    monkeypatch.setattr(writer._stream, "publish", publish)

    await writer._synchronize()
    writer.observe(MetricRecord(metric_type, 12, created_at=reset_time - timedelta(seconds=1) + skew))
    writer._lost = 3

    await writer._synchronize()
    acknowledge.assert_awaited_with(new_window.epoch, writer._id)
    writer.observe(MetricRecord(metric_type, 24, created_at=reset_time + skew))

    assert await writer._flush_batch(new_window.epoch) is True
    (published,) = publish.await_args_list
    epoch, records, lost = published.args
    assert epoch == new_window.epoch
    assert lost == 0
    assert [record.value for record in records] == [24]
    assert [record.created_at for record in records] == [reset_time + timedelta(milliseconds=125)]


@pytest.mark.asyncio
async def test_worker_drops_pending_batch_when_reset_races_flush(monkeypatch: pytest.MonkeyPatch) -> None:
    """A stale generation must be abandoned even if a flush starts before the next poll."""
    writer = KafkaObservationWriter()
    window = KafkaObservationWindow("old", datetime(2026, 6, 1, tzinfo=UTC), kafka_observations.monotonic())
    writer._set_window(window)
    writer.observe(MetricRecord(MetricType.KAFKA_PUBLISH_SEND_DURATION, 12))
    publish = AsyncMock(return_value=False)
    monkeypatch.setattr(writer._stream, "publish", publish)

    assert await writer._flush_batch(window.epoch) is False
    assert not writer.active
    (published,) = publish.await_args_list
    epoch, records, lost = published.args
    assert epoch == window.epoch
    assert [record.value for record in records] == [12]
    assert lost == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("skew", [-timedelta(hours=2), timedelta(hours=2)])
async def test_read_projects_shared_time_to_api_clock(monkeypatch: pytest.MonkeyPatch, skew: timedelta) -> None:
    """Keep samples queryable when the cache and API wall clocks disagree."""
    stream = KafkaObservationStream()
    recorder = MetricsRecorder(prometheus_registry=CollectorRegistry())
    now = datetime.now(UTC)
    server_now = now + skew
    captured_at = server_now - timedelta(seconds=4)
    metric_type = MetricType.KAFKA_PUBLISH_SEND_DURATION
    encoded = json.dumps(
        {
            "id": str(uuid4()),
            "metric_type": metric_type.value,
            "created_at": captured_at.isoformat(),
            "value": 12,
            "unit": "ms",
            "labels": {},
        }
    )
    client = Mock(
        execute_command=AsyncMock(
            return_value=[
                "epoch",
                "0",
                [("1-0", ["record", encoded])],
                str(int(server_now.timestamp())),
                str(server_now.microsecond),
            ]
        )
    )
    monkeypatch.setattr(stream, "_ensure_connected", lambda: client)

    _, _, rows = await stream.read("", "")
    for _, record in rows:
        recorder.store.add(record)

    assert [record.value for record in recorder.query(start_time=now - timedelta(seconds=5))] == [12]
    assert list(recorder.query(start_time=now - timedelta(seconds=3))) == []
