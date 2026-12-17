"""Acceptance boundaries, timestamp meaning and non-blocking Subscribe metrics."""

from datetime import UTC, datetime, timedelta, tzinfo
from unittest.mock import Mock

import pytest
from prometheus_client import generate_latest

from syntara.eventstreams.adapters.kafka_metadata import KafkaTimestampType
from syntara.metrics import kafka_trigger as metrics
from syntara.metrics.kafka import KAFKA_PERF_METRIC_TYPES
from syntara.metrics.recorder import MetricsRecorder
from syntara.metrics.types import MetricType


@pytest.fixture
def capture(monkeypatch: pytest.MonkeyPatch) -> tuple[MetricsRecorder, list[float], datetime]:
    """Control local elapsed time independently of the worker's wall clock."""
    recorder = MetricsRecorder()
    recorder.set_kafka_observer(recorder.store.add, is_active=lambda: True)
    elapsed = [100.0]
    now = datetime(2026, 1, 1, tzinfo=UTC)

    class Clock:
        @classmethod
        def now(cls, tz: tzinfo | None = None) -> datetime:
            return now.astimezone(tz) if tz is not None else now

    monkeypatch.setattr(metrics, "get_metrics_recorder", lambda: recorder)
    monkeypatch.setattr(metrics, "perf_counter", lambda: elapsed[0])
    monkeypatch.setattr(metrics, "datetime", Clock)
    return recorder, elapsed, now


def test_acceptance_excludes_execution_persistence(capture: tuple[MetricsRecorder, list[float], datetime]) -> None:
    recorder, elapsed, now = capture
    with metrics.kafka_trigger(
        timestamp_ms=int(now.timestamp() * 1000) - 70,
        timestamp_type=KafkaTimestampType.log_append_time,
        received_at=now - timedelta(milliseconds=15),
        size=100,
        transport="plaintext",
        retry=False,
    ):
        elapsed[0] += 0.020
        metrics.kafka_trigger_accepted()
        with metrics.kafka_stage("execution_persistence"):
            elapsed[0] += 5
        metrics.kafka_trigger_accepted()  # A second confirmation must not double count.
    values = {
        row.labels["phase"]: row.value
        for row in recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_LATENCY})
        if row.labels["phase"].endswith("_to_acceptance")
    }
    assert values == pytest.approx({"record_to_acceptance": 90, "receipt_to_acceptance": 35})
    stage = list(recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_STAGE_DURATION}))
    assert stage[0].value == pytest.approx(5000)


@pytest.mark.parametrize("outcome", ["no_match", "filter_error", "invalid_content", "redelivery"])
def test_local_outcomes_have_no_acceptance_latency(
    outcome: str, capture: tuple[MetricsRecorder, list[float], datetime]
) -> None:
    recorder, _, now = capture
    with metrics.kafka_trigger(
        timestamp_ms=int(now.timestamp() * 1000),
        timestamp_type=KafkaTimestampType.create_time,
        received_at=now,
        size=100,
        transport="plaintext",
        retry=False,
    ):
        metrics.kafka_trigger_outcome(outcome, redelivery=outcome == "redelivery")
    assert not list(
        recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_LATENCY}, labels={"phase": "record_to_acceptance"})
    )
    assert not list(
        recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_LATENCY}, labels={"phase": "receipt_to_acceptance"})
    )
    status = list(recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_STATUS}))
    assert status[0].labels["outcome"] == outcome
    resolutions = list(
        recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_LATENCY}, labels={"phase": "receipt_to_resolution"})
    )
    assert bool(resolutions) is (outcome == "redelivery")


def test_future_timestamp_is_reported_and_recovery_is_separate(
    capture: tuple[MetricsRecorder, list[float], datetime],
) -> None:
    recorder, _elapsed, now = capture
    with metrics.kafka_trigger(
        timestamp_ms=int(now.timestamp() * 1000) + 60_000,
        timestamp_type=KafkaTimestampType.log_append_time,
        received_at=now,
        size=100,
        transport="plaintext",
        retry=True,
    ):
        metrics.kafka_trigger_accepted(recovered=True)
    latency = list(
        recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_LATENCY}, labels={"phase": "receipt_to_acceptance"})
    )
    assert {row.labels["phase"] for row in latency} == {"receipt_to_acceptance"}
    assert all(row.labels["delivery_kind"] == "redelivery" for row in latency)
    assert list(recorder.query(metric_types={MetricType.KAFKA_SUBSCRIBE_STATUS}, labels={"outcome": "invalid_clock"}))


def test_metrics_failure_does_not_hide_processing_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(metrics, "get_metrics_recorder", Mock(side_effect=RuntimeError("metrics unavailable")))
    with (
        pytest.raises(ValueError, match="processing failure"),
        metrics.kafka_trigger(timestamp_ms=None, timestamp_type=None, size=100, transport="unknown", retry=False),
        metrics.kafka_stage("decode"),
    ):
        message = "processing failure"
        raise ValueError(message)
    assert metrics._current.get() is None


def test_prometheus_drops_raw_correlation_labels() -> None:
    recorder = MetricsRecorder()
    recorder.set_kafka_observer(recorder.store.add, is_active=lambda: True)
    recorder.record(
        MetricType.KAFKA_SUBSCRIBE_STAGE_DURATION,
        10,
        labels={
            "phase": "decode",
            "result": "success",
            "execution_id": "raw-only-execution",
            "workflow_id": "raw-only-workflow",
        },
    )
    scrape = generate_latest(recorder.prometheus.registry).decode()
    assert "raw-only" not in scrape
    assert 'orchestrator_kafka_subscribe_stage_seconds_count{phase="decode",result="success"} 1.0' in scrape


def test_perf_mode_off_preserves_legacy_metrics_without_new_timers(
    capture: tuple[MetricsRecorder, list[float], datetime], monkeypatch: pytest.MonkeyPatch
) -> None:
    recorder, _, now = capture
    recorder.set_kafka_observer(None)
    with metrics.kafka_trigger(
        timestamp_ms=int(now.timestamp() * 1000) - 10,
        timestamp_type=KafkaTimestampType.log_append_time,
        received_at=now,
        size=100,
        transport="plaintext",
        retry=False,
    ):
        assert metrics._current.get() is None
        with monkeypatch.context() as patch:
            patch.setattr(metrics, "perf_counter", Mock(side_effect=AssertionError("new timer ran outside perf mode")))
            with metrics.kafka_stage("decode") as stage:
                stage["result"] = "no_match"
        metrics.kafka_trigger_accepted()
    records = list(recorder.query())
    assert {row.metric_type for row in records} == {
        MetricType.KAFKA_CONSUME_DURATION,
        MetricType.KAFKA_TRIGGER_DURATION,
    }
    assert next(row.labels for row in records if row.metric_type == MetricType.KAFKA_TRIGGER_DURATION) == {
        "result": "success",
        "size_bucket": "small",
    }
    # Direct recorder calls cannot bypass the perf gate, including Prometheus.
    for metric_type in KAFKA_PERF_METRIC_TYPES:
        recorder.record(metric_type, 1, labels={"phase": "decode", "result": "success"})
    assert not list(recorder.query(metric_types=set(KAFKA_PERF_METRIC_TYPES)))
    scrape = generate_latest(recorder.prometheus.registry).decode()
    assert "orchestrator_kafka_subscribe_stage_seconds_count{" not in scrape


def test_new_recovery_and_inspection_paths_do_not_add_legacy_metrics(
    capture: tuple[MetricsRecorder, list[float], datetime],
) -> None:
    recorder, _, _ = capture
    recorder.set_kafka_observer(None)
    for legacy, inspection in ((False, False), (True, True)):
        with metrics.kafka_trigger(
            timestamp_ms=None,
            timestamp_type=None,
            size=100,
            transport="plaintext",
            retry=True,
            legacy=legacy,
            inspection=inspection,
        ):
            metrics.kafka_trigger_accepted(recovered=True)
    assert not list(recorder.query())
