"""Collect perf-mode Kafka observations into the API's in-memory raw store."""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections import deque
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from time import monotonic
from typing import TYPE_CHECKING, ClassVar, cast
from uuid import UUID, uuid4

import structlog
from redis.exceptions import RedisError

from syntara.core.cache.base import BaseRedisClient
from syntara.metrics.dependencies import get_metrics_recorder
from syntara.metrics.kafka import KAFKA_METRIC_TYPES
from syntara.metrics.types import MetricRecord, MetricType

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Awaitable

    from syntara.metrics.recorder import MetricsRecorder

logger = structlog.stdlib.get_logger(__name__)

PERF_TEST_MODE_SETTING = "metrics.perf_test_mode"

_KEY = "syntara:metrics:kafka-perf"
_BUFFER_LIMIT = 8_192
_BATCH_SIZE = 512
_INTERVAL_SECONDS = 0.25
_EPOCH_POLL_SECONDS = 1
_WRITER_LEASE_SECONDS = 10
_WRITERS_READY_TIMEOUT = 5
_IO_TIMEOUT = 2
_READ_RESPONSE_FIELDS = 5
_CLOCK_RESPONSE_FIELDS = 3
_OPEN_RESPONSE_FIELDS = 2

# Epoch changes fence batches and reset loss counters atomically. Redis TIME
# calibrates sample timestamps and writer leases but does not admit records.
_NEW_EPOCH = """
redis.replicate_commands()
local current = redis.call('GET', KEYS[1])
local now = redis.call('TIME')
local seconds = tonumber(now[1]) + tonumber(now[2]) / 1000000
redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', seconds - tonumber(ARGV[4]))
local active = redis.call('ZRANGE', KEYS[4], 0, -1)
if current and ARGV[2] == 'open' then return {current, active} end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
redis.call('DEL', KEYS[2], KEYS[3], KEYS[5])
return {ARGV[1], active}
"""
_CURRENT_EPOCH = """
redis.replicate_commands()
local now = redis.call('TIME')
local seconds = tonumber(now[1]) + tonumber(now[2]) / 1000000
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', seconds - tonumber(ARGV[2]))
redis.call('ZADD', KEYS[2], seconds, ARGV[1])
redis.call('EXPIRE', KEYS[2], ARGV[2])
local epoch = redis.call('GET', KEYS[1])
if not epoch then return nil end
return {epoch, now[1], now[2]}
"""
_ACK = """
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SADD', KEYS[2], ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[3])
return 1
"""
_WRITERS_READY = """
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end
for i = 2, #ARGV do
    if redis.call('SISMEMBER', KEYS[2], ARGV[i]) == 0 then return 0 end
end
return 1
"""
_APPEND = """
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local loss = tonumber(ARGV[4])
local capacity = tonumber(ARGV[2]) - redis.call('XLEN', KEYS[2])
for i = 5, #ARGV do
    if capacity > 0 then
        redis.call('XADD', KEYS[2], '*', 'record', ARGV[i])
        capacity = capacity - 1
    else
        loss = loss + 1
    end
end
if loss > 0 then redis.call('INCRBY', KEYS[3], loss) end
redis.call('EXPIRE', KEYS[2], ARGV[3])
redis.call('EXPIRE', KEYS[3], ARGV[3])
return 1
"""
_READ = """
local epoch = redis.call('GET', KEYS[1])
local now = redis.call('TIME')
if not epoch then return {'', '0', {}, now[1], now[2]} end
local start = '-'
if epoch == ARGV[1] and ARGV[2] ~= '' then start = ARGV[2] end
local rows = redis.call('XRANGE', KEYS[2], start, '+', 'COUNT', tonumber(ARGV[3]) + 1)
if start ~= '-' and #rows > 0 and rows[1][1] == start then table.remove(rows, 1) end
if #rows > tonumber(ARGV[3]) then table.remove(rows) end
return {epoch, redis.call('GET', KEYS[3]) or '0', rows, now[1], now[2]}
"""


def _redis_timestamp(seconds: str, micros: str) -> datetime:
    return datetime.fromtimestamp(int(seconds), UTC) + timedelta(microseconds=int(micros))


@dataclass(frozen=True, slots=True)
class KafkaObservationWindow:
    """One capture generation and its Redis clock calibration."""

    epoch: str
    server_time: datetime
    observed_at: float

    def timestamp(self) -> datetime:
        """Project the Redis sample forward using this worker's monotonic clock."""
        return self.server_time + timedelta(seconds=monotonic() - self.observed_at)


class KafkaObservationStream(BaseRedisClient):
    """Use the existing cache connection for short-lived worker observations."""

    _client_name = "kafka-metrics"
    _keys: ClassVar[tuple[str, ...]] = (_KEY + ":epoch", _KEY + ":records", _KEY + ":dropped")
    _active_writers = _KEY + ":writers"
    _ready_writers = _KEY + ":ready-writers"

    async def _eval(self, script: str, key_count: int, *keys_and_args: str | int) -> object:
        # The Redis annotation combines sync and async clients and assumes a string reply.
        return await cast("Awaitable[object]", self._ensure_connected().eval(script, key_count, *keys_and_args))

    async def open(self, *, reset: bool = False) -> str:
        """Open or rotate capture and wait for the registered workers to join."""
        ttl = max(self._settings.metrics_retention_seconds, 1)
        keys = (*self._keys, self._active_writers, self._ready_writers)
        async with asyncio.timeout(_IO_TIMEOUT):
            result = await self._eval(
                _NEW_EPOCH,
                len(keys),
                *keys,
                uuid4().hex,
                "reset" if reset else "open",
                ttl,
                _WRITER_LEASE_SECONDS,
            )
        if not isinstance(result, list) or len(result) != _OPEN_RESPONSE_FIELDS:
            msg = "Unexpected Kafka observation generation"
            raise RedisError(msg)
        epoch, writers = result
        if writers:
            await self._wait_for_writers(epoch, writers)
        return str(epoch)

    async def _wait_for_writers(self, epoch: str, writers: list[str]) -> None:
        async with asyncio.timeout(_WRITERS_READY_TIMEOUT):
            while True:
                ready = await self._eval(_WRITERS_READY, 2, self._keys[0], self._ready_writers, epoch, *writers)
                if ready == 1:
                    return
                if ready == -1:
                    msg = "Kafka observation generation changed while waiting for workers"
                    raise RedisError(msg)
                await asyncio.sleep(_INTERVAL_SECONDS)

    async def current_window(self, writer: str) -> KafkaObservationWindow | None:
        """Refresh the worker lease and read the generation and shared clock together."""
        async with asyncio.timeout(_IO_TIMEOUT):
            result = await self._eval(
                _CURRENT_EPOCH, 2, self._keys[0], self._active_writers, writer, _WRITER_LEASE_SECONDS
            )
        if result is None:
            return None
        if not isinstance(result, list) or len(result) != _CLOCK_RESPONSE_FIELDS:
            msg = "Unexpected Kafka observation clock sample"
            raise RedisError(msg)
        epoch, seconds, micros = result
        return KafkaObservationWindow(str(epoch), _redis_timestamp(seconds, micros), monotonic())

    async def acknowledge(self, epoch: str, writer: str) -> bool:
        """Acknowledge a locally adopted generation."""
        async with asyncio.timeout(_IO_TIMEOUT):
            result = await self._eval(
                _ACK,
                2,
                self._keys[0],
                self._ready_writers,
                epoch,
                writer,
                _WRITER_LEASE_SECONDS,
            )
        return isinstance(result, int) and result == 1

    async def disable(self) -> None:
        """Stop accepting records and remove the previous run from the transport."""
        async with asyncio.timeout(_IO_TIMEOUT):
            await self._ensure_connected().delete(*self._keys, self._ready_writers)

    async def publish(self, epoch: str, records: list[MetricRecord], lost: int) -> bool:
        """Append a bounded batch only to the generation in which it was captured."""
        fields: list[str | int] = [
            epoch,
            max(self._settings.metrics_max_records, 1),
            max(self._settings.metrics_retention_seconds, 1),
            lost,
        ]
        fields.extend(json.dumps(asdict(record), default=str) for record in records)
        async with asyncio.timeout(_IO_TIMEOUT):
            result = await self._eval(_APPEND, len(self._keys), *self._keys, *fields)
        return isinstance(result, int) and result == 1

    async def read(self, epoch: str, cursor: str) -> tuple[str, int, list[tuple[str, MetricRecord]]]:
        """Read a batch and its generation atomically with respect to reset."""
        async with asyncio.timeout(_IO_TIMEOUT):
            response = await self._eval(_READ, len(self._keys), *self._keys, epoch, cursor, _BATCH_SIZE)
        if not isinstance(response, list) or len(response) != _READ_RESPONSE_FIELDS:
            msg = "Unexpected Kafka observation batch response"
            raise RedisError(msg)
        received_at = datetime.now(UTC)
        generation, lost, entries, seconds, micros = response
        server_time = _redis_timestamp(seconds, micros)
        rows = []
        for stream_id, fields in entries:
            pairs = dict(zip(fields[::2], fields[1::2], strict=True))
            raw = json.loads(pairs["record"])
            # Preserve time since capture while placing the record on the API clock.
            age = max(server_time - datetime.fromisoformat(raw["created_at"]), timedelta())
            rows.append(
                (
                    stream_id,
                    MetricRecord(
                        metric_type=MetricType(raw["metric_type"]),
                        value=raw["value"],
                        unit=raw["unit"],
                        labels=raw["labels"],
                        id=UUID(raw["id"]),
                        created_at=received_at - age,
                    ),
                )
            )
        return str(generation), int(lost), rows


class KafkaObservationWriter:
    """Ship observations off the worker's Publish and Subscribe execution paths."""

    def __init__(self) -> None:
        """Initialize the worker queue and its transport lifecycle."""
        self._stream = KafkaObservationStream()
        self._pending: deque[MetricRecord] = deque(maxlen=_BUFFER_LIMIT)
        self._lost = 0
        self._id = uuid4().hex
        self._window: KafkaObservationWindow | None = None

    @property
    def active(self) -> bool:
        """Return whether this worker is capturing observations in a shared window."""
        return self._window is not None

    def observe(self, record: MetricRecord) -> None:
        """Enqueue a sample with a timestamp independent of the worker's wall clock."""
        if self._window is None:
            return
        if len(self._pending) == _BUFFER_LIMIT:
            self._lost += 1
        self._pending.append(replace(record, created_at=self._window.timestamp()))

    def _set_window(self, window: KafkaObservationWindow | None) -> None:
        previous = self._window.epoch if self._window else None
        current = window.epoch if window else None
        if current != previous:
            self._pending.clear()
            self._lost = 0
        self._window = window

    async def _synchronize(self) -> None:
        window = await self._stream.current_window(self._id)
        self._set_window(window)
        # Acknowledge only after local capture is using the new token.
        if window is not None and not await self._stream.acknowledge(window.epoch, self._id):
            self._set_window(None)

    async def _flush_batch(self, epoch: str) -> bool:
        records = [self._pending.popleft() for _ in range(min(_BATCH_SIZE, len(self._pending)))]
        lost, self._lost = self._lost, 0
        try:
            accepted = await self._stream.publish(epoch, records, lost)
        except (RedisError, OSError, TimeoutError):
            self._lost += lost + len(records)
            logger.warning("kafka_metrics_transport_unavailable")
            return False
        if not accepted:
            self._set_window(None)
        return accepted

    async def run(self) -> None:
        """Flush telemetry off the workflow path and refresh leases during sustained load."""
        next_check = monotonic() + _EPOCH_POLL_SECONDS
        while True:
            await asyncio.sleep(_INTERVAL_SECONDS)
            now = monotonic()
            if now >= next_check:
                # Keep capturing and report transport losses during short cache outages.
                with contextlib.suppress(RedisError, OSError, TimeoutError):
                    await self._synchronize()
                next_check = now + _EPOCH_POLL_SECONDS
            while self._window is not None and (self._pending or self._lost):
                if not await self._flush_batch(self._window.epoch) or monotonic() >= next_check:
                    break

    async def close(self) -> None:
        """Release the worker's cache connection."""
        await self._stream.disconnect()


@contextlib.asynccontextmanager
async def kafka_observation_writer() -> AsyncIterator[None]:
    """Register the recorder observer for one worker process lifetime."""
    recorder = get_metrics_recorder()
    writer = KafkaObservationWriter()
    recorder.set_kafka_observer(writer.observe, is_active=lambda: writer.active)
    try:
        with contextlib.suppress(RedisError, OSError, TimeoutError):
            await writer._synchronize()  # noqa: SLF001
        task = asyncio.create_task(writer.run())
        try:
            yield
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
    finally:
        recorder.set_kafka_observer(None)
        await writer.close()


class KafkaObservationCollector:
    """Catch up the API recorder with this run's worker observations."""

    def __init__(self) -> None:
        """Keep the current stream cursor in this API process."""
        self._lock = asyncio.Lock()
        self._stream = KafkaObservationStream()
        self._epoch = ""
        self._cursor = ""
        self._lost = 0
        self._reset_failed = False
        self._enable_failed = False

    async def enable(self) -> None:
        """Open capture immediately and wait for currently leased workers."""
        async with self._lock:
            try:
                await self._stream.open()
            except (RedisError, OSError, TimeoutError):
                self._enable_failed = True
                logger.warning("kafka_metrics_capture_enable_failed")
            else:
                self._enable_failed = False

    async def collect(self, recorder: MetricsRecorder) -> tuple[bool, int]:
        """Read the current observation generation and materialize its records."""
        async with self._lock:
            if self._reset_failed or self._enable_failed:
                return False, self._lost
            try:
                for _ in range(1 + recorder.store.max_records // _BATCH_SIZE):
                    generation, self._lost, rows = await self._stream.read(self._epoch, self._cursor)
                    if generation != self._epoch:
                        self._replace_generation(recorder, generation)
                    if not generation:
                        return False, self._lost
                    if not rows:
                        break
                    for self._cursor, record in rows:
                        if record.metric_type in KAFKA_METRIC_TYPES:
                            recorder.store.add(record)
                    if len(rows) < _BATCH_SIZE:
                        break
            except (RedisError, OSError, TimeoutError):
                return False, self._lost
            return True, self._lost

    async def reset(self, recorder: MetricsRecorder) -> bool:
        """Fence workers and clear local samples under the collector lock."""
        async with self._lock:
            try:
                generation = await self._stream.open(reset=True)
            except (RedisError, OSError, TimeoutError):
                self._reset_failed = True
                generation = ""
            else:
                self._reset_failed = False
                self._enable_failed = False
            recorder.store.clear()
            self._epoch, self._cursor = generation, ""
            self._lost = 0
            return not self._reset_failed

    async def disable(self, recorder: MetricsRecorder) -> None:
        """Disable collection after a transition out of performance mode."""
        async with self._lock:
            with contextlib.suppress(RedisError, OSError, TimeoutError):
                await self._stream.disable()
            self._replace_generation(recorder, "")
            self._lost = 0
            self._reset_failed = False
            self._enable_failed = False

    async def close(self) -> None:
        """Release the API cache connection."""
        await self._stream.disconnect()

    def _replace_generation(self, recorder: MetricsRecorder, generation: str) -> None:
        recorder.store.clear_types(KAFKA_METRIC_TYPES)
        self._epoch, self._cursor = generation, ""


@lru_cache(maxsize=1)
def get_kafka_observation_collector() -> KafkaObservationCollector:
    """Return the worker metrics collector for this API process."""
    return KafkaObservationCollector()
