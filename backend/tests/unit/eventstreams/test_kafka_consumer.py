"""Kafka partition consumer: client config, epoch tracking, typed positions, lifecycle."""

from __future__ import annotations

import asyncio
import ssl
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID

import pytest
from aiokafka import AIOKafkaConsumer, TopicPartition
from aiokafka.client import AIOKafkaClient
from aiokafka.consumer.group_coordinator import GroupCoordinator
from aiokafka.coordinator.assignors.roundrobin import RoundRobinPartitionAssignor
from aiokafka.errors import (
    GroupAuthorizationFailedError,
    GroupLoadInProgressError,
    IllegalGenerationError,
    KafkaConnectionError,
    KafkaError,
    KafkaTimeoutError,
    OffsetOutOfRangeError,
    UnknownMemberIdError,
    UnknownTopicOrPartitionError,
    UnsupportedVersionError,
)
from aiokafka.protocol.commit import OffsetCommitRequest, OffsetCommitResponse_v0
from aiokafka.protocol.fetch import FetchRequest, FetchResponse_v4, FetchResponse_v11
from aiokafka.protocol.group import LeaveGroupRequest, LeaveGroupResponse_v0
from aiokafka.protocol.metadata import MetadataResponse_v0
from aiokafka.structs import OffsetAndMetadata
from pydantic import SecretStr, ValidationError

from syntara.core.constants import EventSchedulingDefaults, EventStreamLimits
from syntara.eventstreams.adapters.kafka_consumer import (
    KafkaCommitUncertainError,
    KafkaPartitionConsumer,
    _RebalanceListener,
    _ResetAwareKafkaClient,
    _sanitize,
)
from syntara.eventstreams.adapters.kafka_identity import MetadataResponseV10, SourceMetadataRequest
from syntara.eventstreams.adapters.kafka_source_configuration import KafkaSourceConfiguration
from syntara.eventstreams.core.connection import ResolvedKafkaConnection
from syntara.eventstreams.core.consumer import (
    MAX_POSITION_OFFSET,
    IdentityStatus,
    PartitionSetStatus,
    PositionStatus,
    RebalanceCallback,
)
from syntara.eventstreams.core.source_metadata import EventSourceMetadata
from syntara.eventstreams.exceptions import (
    ConsumerNotRunningError,
    KafkaSourceIdentityError,
    KafkaTransportError,
    OwnershipRevokedError,
    StaleEpochError,
)
from syntara.integrations.lib.kafka_client import KafkaPolicyClient
from syntara.metrics import kafka_trigger as kafka_metrics
from syntara.metrics.recorder import MetricsRecorder

if TYPE_CHECKING:
    from collections.abc import Iterator


def _connection() -> ResolvedKafkaConnection:
    return ResolvedKafkaConnection(
        bootstrap_servers=["broker:9092"],
        security_protocol="SASL_SSL",
        sasl_mechanism="SCRAM-SHA-256",
        sasl_plain_username="user",
        sasl_plain_password="s3cret",  # noqa: S106
        ssl_context=None,
    )


def _source_config(
    topic: str = "events.test",
    group_id: str = "syntara.deploy.sub.1",
) -> KafkaSourceConfiguration:
    return KafkaSourceConfiguration(topic=topic, group_id=group_id)


def _mock_consumer() -> AsyncMock:
    consumer = AsyncMock()
    consumer.start = AsyncMock()
    consumer.stop = AsyncMock()
    consumer.subscribe = MagicMock()
    consumer.seek = MagicMock()
    consumer.commit = AsyncMock()
    consumer.committed = AsyncMock(return_value=None)
    consumer.end_offsets = AsyncMock(return_value={})
    consumer.beginning_offsets = AsyncMock(return_value={})
    consumer._client = MagicMock()
    consumer._client.get_random_node.return_value = 1
    consumer._client.send = AsyncMock()
    consumer.pause = MagicMock()
    consumer.resume = MagicMock()
    consumer.getmany = AsyncMock(return_value={})
    consumer._subscription = MagicMock()
    return consumer


def _fetch_context() -> EventSourceMetadata:
    return EventSourceMetadata(
        integration_id=UUID(int=1),
        subscription_id=UUID(int=2),
        source_generation=1,
        received_at=datetime.now(UTC),
    )


@pytest.mark.parametrize("perf_enabled", [False, True])
async def test_fetch_preserves_bytes_headers_and_trusted_coordinates(
    mock_aiokafka: MagicMock, monkeypatch: pytest.MonkeyPatch, *, perf_enabled: bool
) -> None:
    recorder = MetricsRecorder()
    recorder.set_kafka_observer(recorder.store.add, is_active=lambda: perf_enabled)
    monkeypatch.setattr(kafka_metrics, "get_metrics_recorder", lambda: recorder)
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    record = SimpleNamespace(
        value=b'{"count":2}',
        key=b"\xff",
        offset=44,
        timestamp=1234,
        timestamp_type=1,
        headers=[("repeat", b"\xff"), ("repeat", None), ("repeat", b"")],
    )
    returned_at: list[datetime] = []

    async def poll(*_args: object, **_kwargs: object) -> dict[TopicPartition, list[SimpleNamespace]]:
        returned_at.append(datetime.now(UTC))
        return {TopicPartition(adapter.topic, 0): [record]}

    mock_aiokafka.return_value.getmany.side_effect = poll
    context = _fetch_context()
    result = await adapter.fetch([0], context, expected_epoch=adapter.epoch, max_records=3, timeout_ms=100)
    event = result[0][0]
    assert event.value == record.value
    assert event.key == record.key
    assert [(header.name, header.value) for header in event.headers] == record.headers
    assert event.source_metadata.offset == "44"
    assert event.source_metadata.timestamp_type == "log_append_time"
    assert event.source_metadata.received_at == context.received_at
    assert event.source_metadata.received_at < returned_at[0]
    if perf_enabled:
        assert event.metrics_received_at is not None
        assert event.metrics_received_at >= returned_at[0]
        assert event.model_copy(deep=True).metrics_received_at == event.metrics_received_at
    else:
        assert event.metrics_received_at is None
    assert "_metrics_received_at" not in event.model_dump()
    assert "metrics_received_at" not in event.model_json_schema()["properties"]
    mock_aiokafka.return_value.getmany.assert_awaited_once_with(
        TopicPartition(adapter.topic, 0), timeout_ms=100, max_records=3
    )
    mock_aiokafka.return_value.commit.assert_not_awaited()
    await adapter.stop()


async def test_fetch_checks_epoch_before_and_after_broker_wait(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    listener = await _start_with_partitions(adapter, mock_aiokafka, {0})
    epoch = adapter.epoch
    with pytest.raises(StaleEpochError):
        await adapter.fetch([0], _fetch_context(), expected_epoch=epoch - 1, max_records=1, timeout_ms=1)
    mock_aiokafka.return_value.getmany.assert_not_awaited()

    async def revoke(*_args: object, **_kwargs: object) -> dict[TopicPartition, list[object]]:
        await listener.on_partitions_revoked({TopicPartition(adapter.topic, 0)})
        return {}

    mock_aiokafka.return_value.getmany.side_effect = revoke
    with pytest.raises(StaleEpochError):
        await adapter.fetch([0], _fetch_context(), expected_epoch=epoch, max_records=1, timeout_ms=1)
    await adapter.stop()


async def test_empty_paused_fetch_keeps_poll_alive_without_draining_prefetch(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    await adapter.pause([0], expected_epoch=adapter.epoch)
    assert await adapter.fetch([], _fetch_context(), expected_epoch=adapter.epoch, max_records=1, timeout_ms=1) == {}
    mock_aiokafka.return_value.getmany.assert_not_awaited()
    mock_aiokafka.return_value._subscription.fetch_context.assert_called_once_with()
    await adapter.stop()


async def test_fetch_failure_is_not_a_content_result(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    mock_aiokafka.return_value.getmany.side_effect = KafkaConnectionError("password=PRIVATE")
    with pytest.raises(KafkaTransportError) as failure:
        await adapter.fetch([0], _fetch_context(), expected_epoch=adapter.epoch, max_records=1, timeout_ms=1)
    assert "PRIVATE" not in str(failure.value)
    await adapter.stop()


async def test_offset_reset_during_poll_blocks_returned_records_and_commits(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0, 1})
    consumer = mock_aiokafka.return_value

    async def reset(*_args: object, **_kwargs: object) -> dict[TopicPartition, list[object]]:
        adapter._note_offset_reset(0, adapter.epoch)
        return {TopicPartition(adapter.topic, 0): [object()]}

    consumer.getmany.side_effect = reset
    with pytest.raises(KafkaTransportError, match="position reconciliation"):
        await adapter.fetch([0], _fetch_context(), expected_epoch=adapter.epoch, max_records=1, timeout_ms=100)
    consumer.getmany.reset_mock()
    with pytest.raises(KafkaTransportError, match="position reconciliation"):
        await adapter.fetch([0], _fetch_context(), expected_epoch=adapter.epoch, max_records=1, timeout_ms=100)
    consumer.getmany.assert_not_awaited()
    with pytest.raises(KafkaTransportError, match="position reconciliation"):
        await adapter.commit({0: 21}, expected_epoch=adapter.epoch)
    consumer.commit.assert_not_awaited()
    await adapter.commit({1: 115}, expected_epoch=adapter.epoch)
    await adapter.seek(0, 20, expected_epoch=adapter.epoch)
    await adapter.commit({0: 20}, expected_epoch=adapter.epoch)
    assert [call.args[0] for call in consumer.commit.await_args_list] == [
        {TopicPartition(adapter.topic, 1): OffsetAndMetadata(115, "")},
        {TopicPartition(adapter.topic, 0): OffsetAndMetadata(20, "")},
    ]
    await adapter.stop()


async def test_stale_or_unowned_reset_signals_do_not_block_current_assignment(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    adapter._note_offset_reset(0, adapter.epoch - 1)
    adapter._note_offset_reset(1, adapter.epoch)
    assert not adapter._offset_resets
    await adapter.commit({0: 42}, expected_epoch=adapter.epoch)
    adapter._note_offset_reset(0, adapter.epoch)
    await adapter._handle_partitions_revoked({TopicPartition(adapter.topic, 0)})
    assert not adapter._offset_resets
    await adapter.stop()


@pytest.mark.parametrize("version", [4, 11])
async def test_installed_fetch_response_reports_resets_without_changing_protocol(version: int) -> None:
    topic = "events.test"
    error = OffsetOutOfRangeError.errno
    response: FetchResponse_v4 | FetchResponse_v11
    if version == 4:
        response = FetchResponse_v4(
            0,
            [
                (topic, [(0, error, 100, 100, [], b""), (1, 0, 100, 100, [], b"")]),
                ("other-topic", [(2, error, 100, 100, [], b"")]),
            ],
        )
    else:
        response = FetchResponse_v11(
            0,
            0,
            0,
            [
                (topic, [(0, error, 100, 100, 0, [], -1, b""), (1, 0, 100, 100, 0, [], -1, b"")]),
                ("other-topic", [(2, error, 100, 100, 0, [], -1, b"")]),
            ],
        )
    decoded = type(response).decode(response.encode())
    resets = MagicMock()
    client = _ResetAwareKafkaClient(
        topic=topic,
        assignment_epoch=lambda: 7,
        on_reset=resets,
        bootstrap_servers=["broker:9092"],
    )
    request = FetchRequest(100, 1, 4096, 1, [(topic, [(0, 101, 4096)])])
    try:
        with patch.object(KafkaPolicyClient, "send", new_callable=AsyncMock, return_value=decoded):
            result = await client.send(1, request)
        assert result is decoded
        resets.assert_called_once_with(0, 7)
    finally:
        await client.close()


@pytest.mark.parametrize("leave_error", [0, UnknownMemberIdError.errno])
async def test_ambiguous_commit_close_waits_for_broker_membership_fence(monkeypatch, leave_error: int) -> None:
    monkeypatch.setattr(EventSchedulingDefaults, "TRANSIENT_PROBE_SECONDS", 0.001)
    client = _ResetAwareKafkaClient(
        topic="events.test",
        assignment_epoch=lambda: 7,
        on_reset=MagicMock(),
        bootstrap_servers=["broker:9092"],
        commit_group_id="shared-group",
    )
    lookup = AsyncMock(return_value=1)
    monkeypatch.setattr(client, "coordinator_lookup", lookup)
    waiting, acknowledged = asyncio.Event(), asyncio.Event()
    leave_attempts = 0

    async def send(_node, request, **_kwargs: object) -> LeaveGroupResponse_v0:
        nonlocal leave_attempts
        if request.API_KEY == OffsetCommitRequest.API_KEY:
            # A request timeout can leave a broker commit in flight.
            raise KafkaTimeoutError
        assert request.API_KEY == LeaveGroupRequest.API_KEY
        leave_attempts += 1
        if leave_attempts == 1:
            raise KafkaTimeoutError
        waiting.set()
        await acknowledged.wait()
        return LeaveGroupResponse_v0(leave_error)

    original_close = KafkaPolicyClient.close
    closing = None
    try:
        with (
            patch.object(KafkaPolicyClient, "send", new_callable=AsyncMock, side_effect=send),
            patch.object(KafkaPolicyClient, "close", new_callable=AsyncMock) as transport_close,
        ):
            with pytest.raises(KafkaTimeoutError):
                await client.send(1, OffsetCommitRequest("shared-group", 7, "member-a", -1, []))
            closing = asyncio.create_task(client.close())
            await asyncio.wait_for(waiting.wait(), timeout=1)
            assert not closing.done()
            transport_close.assert_not_awaited()
            # No new wire commits are allowed while membership removal waits.
            with pytest.raises(IllegalGenerationError):
                await client.send(1, OffsetCommitRequest("shared-group", 7, "member-a", -1, []))
            acknowledged.set()
            await closing
            transport_close.assert_awaited_once()
            assert leave_attempts == 2
    finally:
        acknowledged.set()
        if closing is not None:
            await closing
        await original_close(client)


@pytest.mark.parametrize(("generation", "member"), [(-1, "member-a"), (7, "")])
async def test_unfenceable_commit_is_rejected_before_it_reaches_the_broker(generation: int, member: str) -> None:
    client = _ResetAwareKafkaClient(
        topic="events.test", assignment_epoch=lambda: 7, on_reset=MagicMock(), bootstrap_servers=["broker:9092"]
    )
    try:
        with patch.object(KafkaPolicyClient, "send", new_callable=AsyncMock) as wire:
            with pytest.raises(IllegalGenerationError):
                await client.send(1, OffsetCommitRequest("shared-group", generation, member, -1, []))
            wire.assert_not_awaited()
    finally:
        await client.close()


@pytest.mark.parametrize("concurrent", [False, True], ids=["only-rejection", "unrelated-commit"])
async def test_group_authorization_rejection_does_not_require_membership_fencing(
    mock_aiokafka, monkeypatch, *, concurrent: bool
) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0, 1})
    consumer = mock_aiokafka.return_value
    client = _ResetAwareKafkaClient(
        topic=adapter.topic,
        assignment_epoch=lambda: adapter.epoch,
        on_reset=MagicMock(),
        bootstrap_servers=["broker:9092"],
        commit_group_id=adapter.group_id,
    )
    monkeypatch.setattr(adapter, "_policy_client", client)
    lookup = AsyncMock()
    monkeypatch.setattr(client, "coordinator_lookup", lookup)

    first = OffsetCommitRequest(adapter.group_id, 7, "member-a", -1, [(adapter.topic, [(0, 5, "")])])
    second = OffsetCommitRequest(adapter.group_id, 7, "member-a", -1, [(adapter.topic, [(1, 10, "")])])
    entered, release = asyncio.Event(), asyncio.Event()

    async def commit(offsets) -> None:
        partition = next(iter(offsets)).partition
        await client.send(1, first if partition == 0 else second)
        if partition == 0:
            raise GroupAuthorizationFailedError

    consumer.commit.side_effect = commit
    consumer.stop.side_effect = client.close

    async def send(_node, request, **_kwargs: object) -> OffsetCommitResponse_v0:
        if request is first:
            return OffsetCommitResponse_v0([(adapter.topic, [(0, GroupAuthorizationFailedError.errno)])])
        assert request is second
        entered.set()
        await release.wait()
        return OffsetCommitResponse_v0([(adapter.topic, [(1, 0)])])

    try:
        with patch.object(KafkaPolicyClient, "send", new_callable=AsyncMock, side_effect=send) as wire:
            other = None
            try:
                if concurrent:
                    other = asyncio.create_task(adapter.commit({1: 10}, expected_epoch=adapter.epoch))
                    await asyncio.wait_for(entered.wait(), timeout=1)
                with pytest.raises(KafkaTransportError) as failure:
                    await adapter.commit({0: 5}, expected_epoch=adapter.epoch)
                assert type(failure.value) is KafkaTransportError
                assert isinstance(failure.value.__cause__, GroupAuthorizationFailedError)
                assert client.has_unsettled_commits is concurrent
            finally:
                release.set()
                if other is not None:
                    await other
            await asyncio.wait_for(adapter.stop(), timeout=1)
            assert wire.await_count == 1 + concurrent
            lookup.assert_not_awaited()
    finally:
        await KafkaPolicyClient.close(client)


async def test_late_definitive_rejection_wakes_the_commit_fence(mock_aiokafka, monkeypatch) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    consumer = mock_aiokafka.return_value
    client = _ResetAwareKafkaClient(
        topic=adapter.topic,
        assignment_epoch=lambda: adapter.epoch,
        on_reset=MagicMock(),
        bootstrap_servers=["broker:9092"],
        commit_group_id=adapter.group_id,
    )
    monkeypatch.setattr(adapter, "_policy_client", client)
    monkeypatch.setattr(client, "coordinator_lookup", AsyncMock(return_value=1))
    monkeypatch.setattr(EventStreamLimits, "OFFSET_COMMIT_TIMEOUT_SECONDS", 0.05)
    release, leave_attempted = asyncio.Event(), asyncio.Event()
    request = OffsetCommitRequest(adapter.group_id, 7, "member-a", -1, [(adapter.topic, [(0, 5, "")])])

    async def send(_node, operation, **_kwargs: object) -> OffsetCommitResponse_v0:
        if operation is request:
            await release.wait()
            return OffsetCommitResponse_v0([(adapter.topic, [(0, GroupAuthorizationFailedError.errno)])])
        assert operation.API_KEY == LeaveGroupRequest.API_KEY
        leave_attempted.set()
        raise GroupAuthorizationFailedError

    async def commit(_offsets) -> None:
        await asyncio.shield(client.send(1, request))

    consumer.stop.side_effect = client.close
    consumer.commit.side_effect = commit
    with patch.object(KafkaPolicyClient, "send", new_callable=AsyncMock, side_effect=send):
        fence = None
        try:
            with pytest.raises(KafkaCommitUncertainError) as failure:
                await adapter.commit({0: 5}, expected_epoch=adapter.epoch)
            fence = asyncio.create_task(adapter.fence_commits(failure.value))
            await asyncio.wait_for(leave_attempted.wait(), timeout=1)
            assert not fence.done()
            release.set()
            await asyncio.wait_for(fence, timeout=1)
            await asyncio.wait_for(adapter.stop(), timeout=1)
            assert failure.value.settled.is_set()
            consumer.stop.assert_awaited_once()
        finally:
            release.set()
            if fence is not None:
                await asyncio.gather(fence, return_exceptions=True)
            await KafkaPolicyClient.close(client)


async def test_definitive_reply_does_not_clear_another_outstanding_write_for_the_same_member() -> None:
    topic = "events.test"
    client = _ResetAwareKafkaClient(
        topic=topic, assignment_epoch=lambda: 7, on_reset=MagicMock(), bootstrap_servers=["broker:9092"]
    )
    first_entered, release_first = asyncio.Event(), asyncio.Event()
    first = OffsetCommitRequest("shared-group", 7, "member-a", -1, [(topic, [(0, 5, "")])])
    second = OffsetCommitRequest("shared-group", 7, "member-a", -1, [(topic, [(1, 10, "")])])

    async def reply(_node, request, **_kwargs: object) -> OffsetCommitResponse_v0:
        if request is first:
            first_entered.set()
            await release_first.wait()
            return OffsetCommitResponse_v0([(topic, [(0, 0)])])
        return OffsetCommitResponse_v0([(topic, [(1, GroupAuthorizationFailedError.errno)])])

    try:
        with patch.object(KafkaPolicyClient, "send", new_callable=AsyncMock, side_effect=reply):
            pending = asyncio.create_task(client.send(1, first))
            try:
                await asyncio.wait_for(first_entered.wait(), timeout=1)
                await client.send(1, second)
                assert client.has_unsettled_commits
            finally:
                release_first.set()
                await pending
        assert not client.has_unsettled_commits
    finally:
        await client.close()


@pytest.mark.parametrize("shutdown", [False, True], ids=["deadline", "shutdown"])
async def test_unbounded_sdk_commit_retries_end_at_deadline_or_shutdown(mock_aiokafka, monkeypatch, *, shutdown):
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    consumer = mock_aiokafka.return_value
    retrying = asyncio.Event()

    async def unavailable(_assignment, _offsets) -> None:
        retrying.set()
        raise GroupLoadInProgressError

    coordinator = SimpleNamespace(
        ensure_coordinator_known=AsyncMock(),
        _commit_lock=asyncio.Lock(),
        _retry_backoff_ms=1,
        _do_commit_offsets=AsyncMock(side_effect=unavailable),
    )
    sdk_commit = None

    async def commit(offsets) -> None:
        nonlocal sdk_commit
        sdk_commit = asyncio.current_task()
        await GroupCoordinator.commit_offsets(coordinator, None, offsets)

    consumer.commit.side_effect = commit
    monkeypatch.setattr(EventStreamLimits, "OFFSET_COMMIT_TIMEOUT_SECONDS", 10 if shutdown else 0.03)
    pending = asyncio.create_task(adapter.commit({0: 5}, expected_epoch=adapter.epoch))
    try:
        await asyncio.wait_for(retrying.wait(), timeout=1)
        if shutdown:
            await asyncio.wait_for(adapter.stop(), timeout=1)
        with pytest.raises(KafkaTransportError, match="timed out or was interrupted"):
            await asyncio.wait_for(pending, timeout=1)
        assert sdk_commit is not None
        assert sdk_commit.cancelled()
    finally:
        await adapter.stop()
        await asyncio.gather(pending, return_exceptions=True)
    assert adapter.commits_interrupted
    consumer.stop.assert_awaited_once()


@pytest.mark.parametrize("lost_reply", [False, True], ids=["sdk-timeout", "lost-wire-reply"])
async def test_position_operation_stays_fenced_after_uncertain_commit(  # noqa: PLR0915 - One broker-fencing scenario.
    mock_aiokafka, monkeypatch, *, lost_reply: bool
) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    epoch = adapter.epoch
    client = _ResetAwareKafkaClient(
        topic=adapter.topic,
        assignment_epoch=lambda: adapter.epoch,
        on_reset=MagicMock(),
        bootstrap_servers=["broker:9092"],
        commit_group_id=adapter.group_id,
    )
    monkeypatch.setattr(adapter, "_policy_client", client)
    monkeypatch.setattr(client, "coordinator_lookup", AsyncMock(return_value=1))
    submitted, awaiting_fence, acknowledged, wire_done = (asyncio.Event() for _ in range(4))
    monkeypatch.setattr(EventStreamLimits, "OFFSET_COMMIT_TIMEOUT_SECONDS", 0.05)
    request = OffsetCommitRequest(adapter.group_id, 7, "member-a", -1, [(adapter.topic, [(0, 50, "")])])

    async def wire(_node, operation, **_kwargs: object) -> LeaveGroupResponse_v0:
        if operation.API_KEY == OffsetCommitRequest.API_KEY:
            assert not submitted.is_set()  # No replacement write may go out.
            submitted.set()
            if lost_reply:
                raise KafkaConnectionError
            await acknowledged.wait()
            wire_done.set()
            raise IllegalGenerationError
        assert operation.API_KEY == LeaveGroupRequest.API_KEY
        awaiting_fence.set()
        await acknowledged.wait()
        if lost_reply:
            wire_done.set()
        return LeaveGroupResponse_v0(0)

    async def write(_assignment, _offsets) -> None:
        # The coordinator shields this coroutine. Observe the old request
        # ending after cancellation of its caller.
        if lost_reply:
            await client.send(1, request)
        else:
            with pytest.raises(IllegalGenerationError):
                await client.send(1, request)

    coordinator = SimpleNamespace(
        ensure_coordinator_known=AsyncMock(), _commit_lock=asyncio.Lock(), _do_commit_offsets=write, _retry_backoff_ms=1
    )
    consumer = mock_aiokafka.return_value

    async def commit(offsets) -> None:
        await GroupCoordinator.commit_offsets(cast("GroupCoordinator", coordinator), None, offsets)

    consumer.commit.side_effect = commit
    consumer.stop.side_effect = client.close
    closing = None
    try:
        with patch.object(KafkaPolicyClient, "send", new_callable=AsyncMock, side_effect=wire):
            with adapter.position_operation(0, expected_epoch=epoch) as acquired:
                assert acquired
                with pytest.raises(KafkaTransportError):
                    await adapter.commit({0: 50}, expected_epoch=epoch)
            assert submitted.is_set()
            assert not wire_done.is_set()
            assert client.has_unsettled_commits
            with adapter.position_operation(0, expected_epoch=epoch) as acquired:
                assert not acquired
            with pytest.raises(KafkaTransportError, match="Offset commits are closed"):
                await adapter.commit({0: 20}, expected_epoch=epoch)

            closing = asyncio.create_task(adapter.stop())
            await asyncio.wait_for(awaiting_fence.wait(), timeout=1)
            assert not closing.done()
            with adapter.position_operation(0, expected_epoch=epoch) as acquired:
                assert not acquired
            acknowledged.set()
            await asyncio.wait_for(closing, timeout=1)
            await asyncio.wait_for(wire_done.wait(), timeout=1)
            assert not client.has_unsettled_commits
    finally:
        acknowledged.set()
        if closing is not None:
            await closing
        await KafkaPolicyClient.close(client)


async def test_sdk_retry_cannot_send_an_offset_from_a_previous_assignment(mock_aiokafka, monkeypatch) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    listener = await _start_with_partitions(adapter, mock_aiokafka, {0})
    epoch = adapter.epoch
    client = _ResetAwareKafkaClient(
        topic=adapter.topic,
        assignment_epoch=lambda: adapter.epoch,
        on_reset=MagicMock(),
        bootstrap_servers=["broker:9092"],
    )
    monkeypatch.setattr(adapter, "_policy_client", client)
    request = OffsetCommitRequest(adapter.group_id, 7, "member-a", -1, [(adapter.topic, [(0, 50, "")])])

    async def write(_assignment, _offsets) -> None:
        await client.send(1, request)
        await listener.on_partitions_assigned({TopicPartition(adapter.topic, 0)})
        raise GroupLoadInProgressError

    coordinator = SimpleNamespace(
        ensure_coordinator_known=AsyncMock(), _commit_lock=asyncio.Lock(), _do_commit_offsets=write, _retry_backoff_ms=1
    )

    async def commit(offsets) -> None:
        await GroupCoordinator.commit_offsets(cast("GroupCoordinator", coordinator), None, offsets)

    mock_aiokafka.return_value.commit.side_effect = commit
    response = OffsetCommitResponse_v0([(adapter.topic, [(0, GroupLoadInProgressError.errno)])])
    try:
        with patch.object(KafkaPolicyClient, "send", new_callable=AsyncMock, return_value=response) as wire:
            with pytest.raises(KafkaTransportError):
                await adapter.commit({0: 50}, expected_epoch=epoch)
            wire.assert_awaited_once()
        assert adapter.epoch != epoch
        assert not adapter.commits_interrupted
    finally:
        await adapter.stop()
        await client.close()


async def test_fetch_client_options_use_deployment_overrides(mock_aiokafka, override_settings) -> None:
    with override_settings(event_fetch_max_records=3, event_queue_max_bytes=4096):
        adapter = KafkaPartitionConsumer(_connection(), _source_config())
        await adapter.start()
        options = mock_aiokafka.call_args.kwargs
        assert options["max_poll_records"] == 3
        assert options["fetch_max_bytes"] == 4096
        assert options["max_partition_fetch_bytes"] == 4096
        await adapter.stop()


@pytest.fixture
def mock_aiokafka() -> Iterator[MagicMock]:
    """Patch AIOKafkaConsumer constructor to return a mock."""
    with patch(
        "syntara.eventstreams.adapters.kafka_consumer.AIOKafkaConsumer",
        return_value=_mock_consumer(),
    ) as mock_cls:
        with patch(
            "syntara.eventstreams.adapters.kafka_consumer._ResetAwareKafkaClient",
            return_value=mock_cls.return_value._client,
        ):
            yield mock_cls


async def _start_with_partitions(
    adapter: KafkaPartitionConsumer,
    mock_cls: MagicMock,
    partitions: set[int],
) -> _RebalanceListener:
    """Start adapter and simulate partition assignment; return listener."""
    await adapter.start()
    listener = mock_cls.return_value.subscribe.call_args.kwargs["listener"]
    topic = adapter.topic
    await listener.on_partitions_assigned({TopicPartition(topic, p) for p in partitions})
    return cast("_RebalanceListener", listener)


# ---------------------------------------------------------------------------
# Client construction
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_client_constructed_with_mandated_config(mock_aiokafka: MagicMock) -> None:
    conn = _connection().model_copy(update={"ssl_context": ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)})
    cfg = _source_config()
    adapter = KafkaPartitionConsumer(conn, cfg)

    await adapter.start()

    mock_aiokafka.assert_called_once()
    kwargs = mock_aiokafka.call_args.kwargs
    assert kwargs["group_id"] == cfg.group_id
    assert kwargs["enable_auto_commit"] is False
    assert kwargs["auto_offset_reset"] == "earliest"
    assert kwargs["isolation_level"] == "read_committed"
    assert kwargs["security_protocol"] == "SASL_SSL"
    assert kwargs["sasl_mechanism"] == "SCRAM-SHA-256"
    assert kwargs["bootstrap_servers"] == conn.bootstrap_servers
    assert conn.sasl_plain_username is not None
    assert conn.sasl_plain_password is not None
    assert kwargs["sasl_plain_username"] == conn.sasl_plain_username.get_secret_value()
    assert kwargs["sasl_plain_password"] == conn.sasl_plain_password.get_secret_value()
    assert kwargs["ssl_context"] is conn.ssl_context
    assert kwargs["partition_assignment_strategy"] == (RoundRobinPartitionAssignor,)
    args, subscribe_kwargs = mock_aiokafka.return_value.subscribe.call_args
    assert args == ([cfg.topic],)
    assert "listener" in subscribe_kwargs

    await adapter.stop()


# ---------------------------------------------------------------------------
# Lifecycle
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_start_stop_are_idempotent_and_clear_assignment(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    assert not bool(adapter.is_running)
    await _start_with_partitions(adapter, mock_aiokafka, {0, 1})
    await adapter.start()
    assert bool(adapter.is_running)
    mock_aiokafka.assert_called_once()

    await adapter.stop()
    await adapter.stop()
    assert not bool(adapter.is_running)
    assert adapter.assignment == frozenset()
    mock_aiokafka.return_value.stop.assert_awaited_once()


@pytest.mark.anyio
async def test_restart_invalidates_epoch_and_clears_assignment(mock_aiokafka: MagicMock) -> None:
    adapter, _ = await _reassigned_adapter(mock_aiokafka)
    await adapter.stop()
    mock_aiokafka.return_value = _mock_consumer()
    await adapter.start()
    assert bool(adapter.is_running)
    assert adapter.assignment == frozenset()
    assert adapter.epoch == 4
    await adapter.stop()


@pytest.mark.anyio
async def test_stop_raises_on_shutdown_error(mock_aiokafka: MagicMock) -> None:
    mock_aiokafka.return_value.stop.side_effect = KafkaError("shutdown error")
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await adapter.start()

    with pytest.raises(KafkaTransportError):
        await adapter.stop()

    assert not bool(adapter.is_running)
    assert adapter._consumer is mock_aiokafka.return_value
    with pytest.raises(KafkaTransportError, match="shutdown is incomplete"):
        await adapter.start()
    with pytest.raises(KafkaTransportError):
        await adapter.stop()
    assert adapter._consumer is mock_aiokafka.return_value
    assert mock_aiokafka.return_value.stop.await_count == 1


@pytest.mark.anyio
async def test_cancelled_stop_retains_consumer_for_retry(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await adapter.start()
    await adapter._handle_partitions_assigned({TopicPartition(adapter.topic, 0)})
    epoch = adapter.epoch
    consumer = mock_aiokafka.return_value
    entered, release = asyncio.Event(), asyncio.Event()

    async def close() -> None:
        entered.set()
        await release.wait()

    consumer.stop.side_effect = close
    async with asyncio.timeout(1):
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(0.01):
                await adapter.stop()
    assert entered.is_set()
    assert adapter.epoch == epoch + 1
    assert not adapter.assignment
    assert adapter._consumer is consumer
    assert adapter._stop_task is not None
    assert not adapter._stop_task.done()
    release.set()
    await adapter.stop()
    assert adapter.epoch == epoch + 1
    assert vars(adapter)["_consumer"] is None
    assert consumer.stop.await_count == 1


async def test_cancelled_start_retains_partial_client_until_stop(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    consumer = mock_aiokafka.return_value
    entered, release = asyncio.Event(), asyncio.Event()

    async def start() -> None:
        entered.set()
        await release.wait()

    consumer.start.side_effect = start
    task = asyncio.create_task(adapter.start())
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not adapter.is_running
    assert adapter._consumer is consumer
    with pytest.raises(KafkaTransportError, match="shutdown is incomplete"):
        await adapter.start()
    mock_aiokafka.assert_called_once()
    await adapter.stop()
    await adapter.stop()
    consumer.stop.assert_awaited_once()
    consumer.subscribe.assert_not_called()
    assert vars(adapter)["_consumer"] is None


async def test_failed_start_retains_client_when_cleanup_times_out(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    consumer = mock_aiokafka.return_value
    consumer.start.side_effect = KafkaConnectionError("unavailable")
    entered, release = asyncio.Event(), asyncio.Event()

    async def close() -> None:
        entered.set()
        await release.wait()

    consumer.stop.side_effect = close
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.01):
            await adapter.start()
    assert entered.is_set()
    assert adapter._consumer is consumer
    with pytest.raises(KafkaTransportError, match="shutdown is incomplete"):
        await adapter.start()
    release.set()
    await adapter.stop()
    consumer.stop.assert_awaited_once()
    assert vars(adapter)["_consumer"] is None


@pytest.mark.anyio
@pytest.mark.parametrize("commit_fails", [False, True], ids=["drained", "drain-failed"])
async def test_stop_allows_revoke_drain_before_final_cleanup(mock_aiokafka: MagicMock, *, commit_fails: bool) -> None:
    """Shutdown keeps the assigned epoch valid while a revoke callback drains."""
    callback_epoch: int | None = None

    class _DrainCallback:
        async def on_partitions_assigned(self, partitions: frozenset[int], epoch: int) -> None:
            pass

        async def on_partitions_revoked(self, partitions: frozenset[int], epoch: int) -> None:
            nonlocal callback_epoch
            callback_epoch = epoch
            assert adapter.is_running
            await adapter.seek(0, 100, expected_epoch=epoch)
            await adapter.commit(dict.fromkeys(partitions, 100), expected_epoch=epoch)

    adapter = KafkaPartitionConsumer(_connection(), _source_config(), rebalance_callback=_DrainCallback())
    listener = await _start_with_partitions(adapter, mock_aiokafka, {0})
    assigned_epoch = adapter.epoch
    consumer = mock_aiokafka.return_value

    async def revoke_during_stop() -> None:
        await listener.on_partitions_revoked({TopicPartition(adapter.topic, 0)})

    consumer.stop.side_effect = revoke_during_stop
    if commit_fails:
        consumer.commit.side_effect = KafkaError("drain commit failed")
        with pytest.raises(KafkaTransportError):
            await adapter.stop()
    else:
        await adapter.stop()

    assert callback_epoch == assigned_epoch
    consumer.seek.assert_called_once_with(TopicPartition(adapter.topic, 0), 100)
    consumer.commit.assert_awaited_once_with({TopicPartition(adapter.topic, 0): OffsetAndMetadata(100, "")})
    assert not adapter.is_running
    assert adapter._consumer is (consumer if commit_fails else None)
    assert adapter.assignment == frozenset()
    assert adapter.epoch > assigned_epoch
    with pytest.raises(ConsumerNotRunningError):
        await adapter.commit({0: 101}, expected_epoch=assigned_epoch)
    with pytest.raises(StaleEpochError):
        await adapter.observe_source_identity(expected_epoch=assigned_epoch)
    if commit_fails:
        with pytest.raises(KafkaTransportError):
            await adapter.stop()
    else:
        await adapter.stop()
    consumer.stop.assert_awaited_once()


@pytest.mark.anyio
async def test_cancelled_stop_still_invalidates_assignment(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    epoch = adapter.epoch
    mock_aiokafka.return_value.stop.side_effect = asyncio.CancelledError
    with pytest.raises(asyncio.CancelledError):
        await adapter.stop()
    assert not adapter.is_running
    assert adapter._consumer is mock_aiokafka.return_value
    assert adapter.assignment == frozenset()
    assert adapter.epoch > epoch


@pytest.mark.anyio
async def test_operations_rejected_when_stopped() -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    with pytest.raises(ConsumerNotRunningError), adapter.position_operation(0, expected_epoch=0):
        pytest.fail("Stopped consumer granted a position operation")
    with pytest.raises(ConsumerNotRunningError):
        await adapter.seek(0, 100, expected_epoch=adapter.epoch)
    with pytest.raises(ConsumerNotRunningError):
        await adapter.commit({0: 100}, expected_epoch=adapter.epoch)
    with pytest.raises(ConsumerNotRunningError):
        await adapter.committed([0])
    with pytest.raises(ConsumerNotRunningError):
        await adapter.end_offsets([0])
    with pytest.raises(ConsumerNotRunningError):
        await adapter.pause([0], expected_epoch=0)
    with pytest.raises(ConsumerNotRunningError):
        await adapter.resume([0], expected_epoch=0)


async def test_position_operations_exclude_competing_calls_but_not_other_partitions(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0, 1})
    with adapter.position_operation(0, expected_epoch=adapter.epoch) as first:
        assert first
        with adapter.position_operation(0, expected_epoch=adapter.epoch) as competing:
            assert not competing
        with adapter.position_operation(1, expected_epoch=adapter.epoch) as independent:
            assert independent
    with adapter.position_operation(0, expected_epoch=adapter.epoch) as retried:
        assert retried
    await adapter.stop()


async def test_position_operation_releases_after_failure(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    with pytest.raises(RuntimeError, match="failed"), adapter.position_operation(0, expected_epoch=adapter.epoch):
        msg = "failed"
        raise RuntimeError(msg)
    with adapter.position_operation(0, expected_epoch=adapter.epoch) as retried:
        assert retried
    await adapter.stop()


async def test_reassignment_does_not_release_an_outstanding_position_operation(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    listener = await _start_with_partitions(adapter, mock_aiokafka, {0})
    epoch = adapter.epoch
    with adapter.position_operation(0, expected_epoch=epoch) as first:
        assert first
        await listener.on_partitions_revoked({TopicPartition(adapter.topic, 0)})
        await listener.on_partitions_assigned({TopicPartition(adapter.topic, 0)})
        with pytest.raises(StaleEpochError), adapter.position_operation(0, expected_epoch=epoch):
            pytest.fail("Stale epoch granted a position operation")
        with adapter.position_operation(0, expected_epoch=adapter.epoch) as competing:
            assert not competing
    with adapter.position_operation(0, expected_epoch=adapter.epoch) as retried:
        assert retried
    with pytest.raises(OwnershipRevokedError), adapter.position_operation(1, expected_epoch=adapter.epoch):
        pytest.fail("Unassigned partition granted a position operation")
    await adapter.stop()


# ---------------------------------------------------------------------------
# Rebalance and epoch tracking
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_rebalance_updates_assignment_and_epoch(mock_aiokafka: MagicMock) -> None:
    callback = AsyncMock(spec=RebalanceCallback)
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"), rebalance_callback=callback)
    await adapter.start()

    listener = mock_aiokafka.return_value.subscribe.call_args.kwargs["listener"]

    assert adapter.epoch == 0
    assert adapter.assignment == frozenset()

    await listener.on_partitions_assigned({TopicPartition("t", 0), TopicPartition("t", 1)})
    assert adapter.assignment == frozenset({0, 1})
    assert adapter.epoch == 1
    callback.on_partitions_assigned.assert_awaited_once_with(frozenset({0, 1}), 1)

    await listener.on_partitions_revoked({TopicPartition("t", 1)})
    assert adapter.assignment == frozenset({0})
    assert adapter.epoch == 2
    callback.on_partitions_revoked.assert_awaited_once_with(frozenset({1}), 1)

    await listener.on_partitions_assigned({TopicPartition("t", 0), TopicPartition("t", 2)})
    assert adapter.assignment == frozenset({0, 2})
    assert adapter.epoch == 3

    await adapter.stop()


@pytest.mark.anyio
@pytest.mark.parametrize("commit_fails", [False, True], ids=["drained", "drain-failed"])
async def test_revoke_allows_drain_then_invalidates_ownership(mock_aiokafka: MagicMock, *, commit_fails: bool) -> None:
    committed_epoch: int | None = None

    class _DrainCallback:
        async def on_partitions_assigned(self, partitions: frozenset[int], epoch: int) -> None:
            pass

        async def on_partitions_revoked(self, partitions: frozenset[int], epoch: int) -> None:
            nonlocal committed_epoch
            committed_epoch = epoch
            await adapter.commit(dict.fromkeys(partitions, 100), expected_epoch=epoch)

    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"), rebalance_callback=_DrainCallback())
    listener = await _start_with_partitions(adapter, mock_aiokafka, {0, 1})

    revoked = {TopicPartition("t", 0), TopicPartition("t", 1)}
    if commit_fails:
        mock_aiokafka.return_value.commit.side_effect = KafkaError("commit failed")
        with pytest.raises(KafkaTransportError):
            await listener.on_partitions_revoked(revoked)
    else:
        await listener.on_partitions_revoked(revoked)

    assert committed_epoch == 1
    mock_aiokafka.return_value.commit.assert_awaited_once()
    assert adapter.epoch == 2
    assert adapter.assignment == frozenset()

    with pytest.raises(StaleEpochError):
        await adapter.commit({0: 101}, expected_epoch=1)

    await adapter.stop()


@pytest.mark.anyio
async def test_empty_revocation_is_noop(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await adapter.start()
    listener = mock_aiokafka.return_value.subscribe.call_args.kwargs["listener"]

    await listener.on_partitions_revoked(set())
    assert adapter.epoch == 0

    await adapter.stop()


# ---------------------------------------------------------------------------
# Stale epoch rejection
# ---------------------------------------------------------------------------


async def _reassigned_adapter(mock_cls: MagicMock) -> tuple[KafkaPartitionConsumer, _RebalanceListener]:
    """Return an adapter after an assignment, revocation, and reassignment."""
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    listener = await _start_with_partitions(adapter, mock_cls, {0})
    await listener.on_partitions_revoked({TopicPartition("t", 0)})
    await listener.on_partitions_assigned({TopicPartition("t", 0)})
    return adapter, listener


@pytest.mark.anyio
async def test_seek_rejects_stale_epoch(mock_aiokafka: MagicMock) -> None:
    adapter, _ = await _reassigned_adapter(mock_aiokafka)

    with pytest.raises(StaleEpochError, match="expected 0") as exc_info:
        await adapter.seek(0, 100, expected_epoch=0)

    assert exc_info.value.expected_epoch == 0
    assert exc_info.value.current_epoch == 3
    mock_aiokafka.return_value.seek.assert_not_called()
    await adapter.seek(0, 100, expected_epoch=adapter.epoch)
    await adapter.stop()


@pytest.mark.anyio
async def test_commit_rejects_stale_epoch(mock_aiokafka: MagicMock) -> None:
    adapter, _ = await _reassigned_adapter(mock_aiokafka)

    with pytest.raises(StaleEpochError):
        await adapter.commit({0: 42}, expected_epoch=0)

    await adapter.stop()


@pytest.mark.anyio
async def test_pause_rejects_stale_epoch(mock_aiokafka: MagicMock) -> None:
    adapter, _ = await _reassigned_adapter(mock_aiokafka)

    with pytest.raises(StaleEpochError):
        await adapter.pause([0], expected_epoch=0)

    await adapter.stop()


@pytest.mark.anyio
async def test_resume_rejects_stale_epoch(mock_aiokafka: MagicMock) -> None:
    adapter, _ = await _reassigned_adapter(mock_aiokafka)

    with pytest.raises(StaleEpochError):
        await adapter.resume([0], expected_epoch=0)

    await adapter.stop()


# ---------------------------------------------------------------------------
# Ownership checks
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_seek_rejects_unassigned_partition(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await _start_with_partitions(adapter, mock_aiokafka, {0})

    with pytest.raises(OwnershipRevokedError, match="Partition 5") as exc_info:
        await adapter.seek(5, 100, expected_epoch=adapter.epoch)

    assert exc_info.value.partition == 5
    mock_aiokafka.return_value.seek.assert_not_called()

    await adapter.stop()


@pytest.mark.anyio
async def test_commit_rejects_unassigned_partition(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await _start_with_partitions(adapter, mock_aiokafka, {0})

    with pytest.raises(OwnershipRevokedError):
        await adapter.commit({0: 10, 3: 20}, expected_epoch=adapter.epoch)

    await adapter.stop()


@pytest.mark.anyio
async def test_resume_rejects_unassigned_partition(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await _start_with_partitions(adapter, mock_aiokafka, {0})

    with pytest.raises(OwnershipRevokedError):
        await adapter.resume([0, 5], expected_epoch=adapter.epoch)

    await adapter.stop()


# ---------------------------------------------------------------------------
# Explicit commit maps
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_commit_passes_explicit_offset_map(mock_aiokafka: MagicMock) -> None:
    consumer_instance = mock_aiokafka.return_value
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await _start_with_partitions(adapter, mock_aiokafka, {0, 1})

    await adapter.commit({0: 42, 1: 99}, expected_epoch=adapter.epoch)

    consumer_instance.commit.assert_awaited_once()
    offset_map = consumer_instance.commit.call_args.args[0]
    assert offset_map[TopicPartition("t", 0)] == OffsetAndMetadata(42, "")
    assert offset_map[TopicPartition("t", 1)] == OffsetAndMetadata(99, "")

    await adapter.stop()


@pytest.mark.anyio
async def test_commit_wraps_kafka_error(mock_aiokafka: MagicMock) -> None:
    mock_aiokafka.return_value.commit.side_effect = KafkaError("commit failed password=x")
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await _start_with_partitions(adapter, mock_aiokafka, {0})

    with pytest.raises(KafkaTransportError, match="password=\\*\\*\\*"):
        await adapter.commit({0: 10}, expected_epoch=adapter.epoch)

    await adapter.stop()


# ---------------------------------------------------------------------------
# Seek error wrapping
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_seek_wraps_kafka_error(mock_aiokafka: MagicMock) -> None:
    mock_aiokafka.return_value.seek.side_effect = KafkaError("seek failed secret=abc")
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await _start_with_partitions(adapter, mock_aiokafka, {0})

    with pytest.raises(KafkaTransportError, match="secret=\\*\\*\\*"):
        await adapter.seek(0, 100, expected_epoch=adapter.epoch)

    await adapter.stop()


# ---------------------------------------------------------------------------
# Committed position reads
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_committed_unavailable_on_timeout(mock_aiokafka: MagicMock) -> None:
    consumer_instance = mock_aiokafka.return_value
    consumer_instance.committed = AsyncMock(side_effect=KafkaTimeoutError())
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await adapter.start()

    results = await adapter.committed([0], timeout_ms=100)
    assert results[0].status == PositionStatus.UNAVAILABLE
    assert results[0].error is not None

    await adapter.stop()


@pytest.mark.anyio
async def test_committed_unavailable_on_kafka_error(mock_aiokafka: MagicMock) -> None:
    consumer_instance = mock_aiokafka.return_value
    consumer_instance.committed = AsyncMock(side_effect=KafkaError("broker gone"))
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await adapter.start()

    results = await adapter.committed([0])
    assert results[0].status == PositionStatus.UNAVAILABLE
    assert results[0].error == "committed position lookup failed"

    await adapter.stop()


@pytest.mark.anyio
async def test_committed_multiple_partitions_mixed(mock_aiokafka: MagicMock) -> None:
    async def _side_effect(tp: TopicPartition) -> int | None:
        if tp.partition == 0:
            return 100
        return None

    consumer_instance = mock_aiokafka.return_value
    consumer_instance.committed = AsyncMock(side_effect=_side_effect)
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await _start_with_partitions(adapter, mock_aiokafka, {0, 1})

    results = await adapter.committed([0, 1, 5])
    assert results[0].status == PositionStatus.VERIFIED
    assert results[0].offset == 100
    assert results[1].status == PositionStatus.ABSENT
    assert results[1].offset is None
    assert results[5].status == PositionStatus.UNCERTAIN
    assert results[5].offset is None
    assert results[5].error is not None

    await adapter.stop()


# ---------------------------------------------------------------------------
# End offsets (visible-end boundary)
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_end_offsets_unavailable_on_timeout(mock_aiokafka: MagicMock) -> None:
    consumer_instance = mock_aiokafka.return_value
    consumer_instance.end_offsets = AsyncMock(side_effect=KafkaTimeoutError())
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await adapter.start()

    results = await adapter.end_offsets([0], timeout_ms=100)
    assert results[0].status == PositionStatus.UNAVAILABLE

    await adapter.stop()


@pytest.mark.anyio
async def test_end_offsets_distinguishes_verified_missing_and_unknown_partitions(mock_aiokafka: MagicMock) -> None:
    tp0 = TopicPartition("events.test", 0)
    consumer_instance = mock_aiokafka.return_value
    consumer_instance.end_offsets = AsyncMock(return_value={tp0: 100, TopicPartition("events.test", 2): -1})
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await adapter.start()

    results = await adapter.end_offsets([0, 1, 2])
    assert results[0].status == PositionStatus.VERIFIED
    assert results[0].offset == 100
    assert results[1].status == PositionStatus.UNCERTAIN
    assert results[1].offset is None
    assert results[2].status == PositionStatus.UNCERTAIN
    assert results[2].offset is None

    await adapter.stop()


@pytest.mark.anyio
async def test_end_offsets_unavailable_on_kafka_error(mock_aiokafka: MagicMock) -> None:
    consumer_instance = mock_aiokafka.return_value
    consumer_instance.end_offsets = AsyncMock(side_effect=KafkaError("not available"))
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await adapter.start()

    results = await adapter.end_offsets([0, 1])
    assert results[0].status == PositionStatus.UNAVAILABLE
    assert results[1].status == PositionStatus.UNAVAILABLE

    await adapter.stop()


# ---------------------------------------------------------------------------
# Pause / resume
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_pause_and_resume(mock_aiokafka: MagicMock) -> None:
    consumer_instance = mock_aiokafka.return_value
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await _start_with_partitions(adapter, mock_aiokafka, {0, 1})

    await adapter.pause([0, 1], expected_epoch=adapter.epoch)
    consumer_instance.pause.assert_called_once()
    paused_tps = set(consumer_instance.pause.call_args.args)
    assert TopicPartition("t", 0) in paused_tps
    assert TopicPartition("t", 1) in paused_tps

    await adapter.resume([0], expected_epoch=adapter.epoch)
    consumer_instance.resume.assert_called_once()
    resumed_tps = set(consumer_instance.resume.call_args.args)
    assert TopicPartition("t", 0) in resumed_tps

    await adapter.stop()


@pytest.mark.anyio
async def test_pause_rejects_unassigned_partition(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config(topic="t"))
    await _start_with_partitions(adapter, mock_aiokafka, {0})

    with pytest.raises(OwnershipRevokedError):
        await adapter.pause([0, 5], expected_epoch=adapter.epoch)

    await adapter.stop()


# ---------------------------------------------------------------------------
# Error sanitization
# ---------------------------------------------------------------------------


def test_sanitize_scrubs_credentials() -> None:
    raw = "KafkaConnectionError: password=s3cret username=admin sasl_plain_password=abc"
    cleaned = _sanitize(raw)
    assert "s3cret" not in cleaned
    assert "admin" not in cleaned
    assert "abc" not in cleaned
    assert "password=***" in cleaned


@pytest.mark.anyio
async def test_start_wraps_kafka_error(mock_aiokafka: MagicMock) -> None:
    mock_aiokafka.return_value.start.side_effect = KafkaConnectionError("Cannot connect password=secret")
    adapter = KafkaPartitionConsumer(_connection(), _source_config())

    with pytest.raises(KafkaTransportError, match="password=\\*\\*\\*"):
        await adapter.start()

    mock_aiokafka.return_value.stop.assert_awaited_once()
    assert not bool(adapter.is_running)
    await adapter.stop()
    mock_aiokafka.return_value.stop.assert_awaited_once()


# ---------------------------------------------------------------------------
# ResolvedKafkaConnection
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("representation", ["repr", "str", "dict", "model_dump", "json_dump", "model_dump_json"])
def test_connection_outputs_redact_secrets(representation: str) -> None:
    conn = ResolvedKafkaConnection(
        bootstrap_servers=["broker:9092"],
        security_protocol="SASL_SSL",
        sasl_mechanism="SCRAM-SHA-256",
        sasl_plain_username="private-runtime-principal",
        sasl_plain_password="supersecret",  # noqa: S106
        ssl_context=None,
    )
    output = {
        "repr": repr(conn),
        "str": str(conn),
        "dict": str(dict(conn)),
        "model_dump": str(conn.model_dump()),
        "json_dump": str(conn.model_dump(mode="json")),
        "model_dump_json": conn.model_dump_json(),
    }[representation]
    assert "supersecret" not in output
    assert "private-runtime-principal" not in output
    assert isinstance(conn.sasl_plain_username, SecretStr)
    assert isinstance(conn.sasl_plain_password, SecretStr)
    assert str(conn) == repr(conn)
    # Explicit include requests must not override the credential exclusion.
    assert conn.model_dump(include={"sasl_plain_username", "sasl_plain_password"}) == {}


@pytest.mark.anyio
@pytest.mark.parametrize("authenticated", [False, True])
async def test_credentials_are_unwrapped_only_for_consumer_construction(
    mock_aiokafka: MagicMock, *, authenticated: bool
) -> None:
    username = "private-runtime-principal" if authenticated else None
    password = "  secret with spaces  " if authenticated else None
    connection = ResolvedKafkaConnection(
        bootstrap_servers=["broker:9092"],
        security_protocol="SASL_SSL" if authenticated else "SSL",
        sasl_plain_username=username,
        sasl_plain_password=password,
    )
    adapter = KafkaPartitionConsumer(connection, _source_config())
    await adapter.start()
    kwargs = mock_aiokafka.call_args.kwargs
    assert kwargs["sasl_plain_username"] == username
    assert kwargs["sasl_plain_password"] == password
    await adapter.stop()


def test_connection_frozen() -> None:
    conn = _connection()
    with pytest.raises(ValidationError):
        conn.security_protocol = "PLAINTEXT"


def test_connection_has_ssl_context() -> None:
    conn_without = _connection()
    assert not conn_without.has_ssl_context()

    conn_with = ResolvedKafkaConnection(
        bootstrap_servers=["b:9092"],
        security_protocol="SSL",
        ssl_context=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT),
    )
    assert conn_with.has_ssl_context()


@pytest.mark.anyio
async def test_beginning_offsets_validates_each_exact_partition(mock_aiokafka: MagicMock) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    consumer = mock_aiokafka.return_value
    values = [0, MAX_POSITION_OFFSET, -1, MAX_POSITION_OFFSET + 1, None, True, 1.5, "12"]
    consumer.beginning_offsets.return_value = {
        TopicPartition(adapter.topic, partition): value for partition, value in enumerate(values)
    }
    consumer.beginning_offsets.return_value[TopicPartition("other-topic", 8)] = 10
    result = await adapter.beginning_offsets(range(9), expected_epoch=adapter.epoch)
    assert [result[p].offset for p in (0, 1)] == [0, MAX_POSITION_OFFSET]
    assert all(result[p].status == PositionStatus.UNCERTAIN for p in range(2, 9))
    consumer.beginning_offsets.assert_awaited_once_with([TopicPartition(adapter.topic, p) for p in range(9)])
    consumer.seek.assert_not_called()
    consumer.commit.assert_not_awaited()
    # Observing an unassigned partition cannot authorize a subsequent write.
    with pytest.raises(OwnershipRevokedError):
        await adapter.seek(1, 0, expected_epoch=adapter.epoch)
    with pytest.raises(OwnershipRevokedError):
        await adapter.commit({1: 0}, expected_epoch=adapter.epoch)
    await adapter.stop()


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("error", "status"),
    [
        (UnknownTopicOrPartitionError(), PositionStatus.UNCERTAIN),
        (KafkaError("sasl password=s3cret broker:9092"), PositionStatus.UNAVAILABLE),
        (KafkaTimeoutError(), PositionStatus.UNAVAILABLE),
    ],
)
async def test_beginning_offsets_failures_are_explicit_and_sanitized(
    mock_aiokafka: MagicMock, error: Exception, status: PositionStatus
) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    mock_aiokafka.return_value.beginning_offsets.side_effect = error
    result = await adapter.beginning_offsets([0, 1], expected_epoch=adapter.epoch)
    assert all(item.status == status and item.offset is None for item in result.values())
    assert "s3cret" not in str(result)
    assert "broker:9092" not in str(result)
    await adapter.stop()


@pytest.mark.anyio
@pytest.mark.parametrize("operation", ["beginning", "identity"])
async def test_observation_timeouts_cancel_pending_io(mock_aiokafka: MagicMock, operation: str) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    cancelled = asyncio.Event()

    async def pending(*args: object) -> None:
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    consumer = mock_aiokafka.return_value
    if operation == "beginning":
        consumer.beginning_offsets.side_effect = pending
        positions = await adapter.beginning_offsets([0], expected_epoch=adapter.epoch, timeout_ms=1)
        assert positions[0].status == PositionStatus.UNAVAILABLE
    else:
        consumer._client.send.side_effect = pending
        identity = await adapter.observe_source_identity(expected_epoch=adapter.epoch, timeout_ms=1)
        assert identity.topic_id.status == IdentityStatus.UNAVAILABLE
        assert identity.partitions.status == PartitionSetStatus.UNAVAILABLE
        assert identity.partitions.partition_ids is None
    assert cancelled.is_set()
    await adapter.stop()


@pytest.mark.anyio
@pytest.mark.parametrize("operation", ["beginning", "end", "committed", "identity"])
@pytest.mark.parametrize("transition", ["reassign", "revoke", "restart"])
async def test_observations_reject_assignment_changes_during_io(
    mock_aiokafka: MagicMock, operation: str, transition: str
) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    listener = await _start_with_partitions(adapter, mock_aiokafka, {0})
    epoch = adapter.epoch

    async def changed(*args: object) -> object:
        if transition == "reassign":
            await listener.on_partitions_assigned({TopicPartition(adapter.topic, 0)})
        elif transition == "revoke":
            await listener.on_partitions_revoked({TopicPartition(adapter.topic, 0)})
        else:
            await adapter.stop()
            await adapter.start()
        if operation == "identity":
            return MetadataResponse_v0(brokers=[], topics=[(0, adapter.topic, [(0, 0, 1, [1], [1])])])
        return {TopicPartition(adapter.topic, 0): 10} if operation != "committed" else 10

    consumer = mock_aiokafka.return_value
    if operation == "identity":
        consumer._client.send.side_effect = changed
    else:
        getattr(
            consumer, {"beginning": "beginning_offsets", "end": "end_offsets", "committed": "committed"}[operation]
        ).side_effect = changed
    with pytest.raises(StaleEpochError):
        if operation == "identity":
            await adapter.observe_source_identity(expected_epoch=epoch)
        elif operation == "beginning":
            await adapter.beginning_offsets([0], expected_epoch=epoch)
        elif operation == "end":
            await adapter.end_offsets([0], expected_epoch=epoch)
        else:
            await adapter.committed([0], expected_epoch=epoch)
    # A stale epoch also prevents starting another broker lookup.
    consumer.beginning_offsets.reset_mock()
    consumer._client.send.reset_mock()
    with pytest.raises(StaleEpochError):
        await adapter.beginning_offsets([0], expected_epoch=epoch)
    with pytest.raises(StaleEpochError):
        await adapter.observe_source_identity(expected_epoch=epoch)
    consumer.beginning_offsets.assert_not_awaited()
    consumer._client.send.assert_not_awaited()
    await adapter.stop()


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("error", "status"),
    [
        (UnsupportedVersionError(), IdentityStatus.UNSUPPORTED),
        (KafkaError("password=s3cret broker:9092"), IdentityStatus.UNAVAILABLE),
        (ValueError("password=s3cret"), IdentityStatus.UNCERTAIN),
        (UnknownTopicOrPartitionError(), IdentityStatus.UNKNOWN_TOPIC),
    ],
)
async def test_identity_failures_never_claim_verified_identifiers(
    mock_aiokafka: MagicMock, error: Exception, status: IdentityStatus
) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    consumer = mock_aiokafka.return_value
    consumer._client.send.side_effect = error
    result = await adapter.observe_source_identity(expected_epoch=adapter.epoch)
    assert result.topic_id.status == status
    assert result.cluster_id.status != IdentityStatus.VERIFIED
    assert result.topic_id.value is None
    assert result.partitions.status == (
        PartitionSetStatus.UNCERTAIN if status == IdentityStatus.UNCERTAIN else PartitionSetStatus.UNAVAILABLE
    )
    assert result.partitions.partition_ids is None
    assert "s3cret" not in result.model_dump_json()
    assert "broker:9092" not in result.model_dump_json()
    consumer._client.get_random_node.return_value = None
    consumer._client.send.reset_mock()
    result = await adapter.observe_source_identity(expected_epoch=adapter.epoch)
    assert result.topic_id.status == IdentityStatus.UNAVAILABLE
    assert result.partitions.status == PartitionSetStatus.UNAVAILABLE
    assert result.partitions.partition_ids is None
    consumer._client.send.assert_not_awaited()
    await adapter.stop()


def _identity_metadata(topic: str, topic_id: UUID) -> MetadataResponseV10:
    return MetadataResponseV10(
        throttle_time_ms=0,
        brokers=[],
        cluster_id="cluster-A",
        controller_id=1,
        topics=[(0, topic, topic_id, False, [(0, 0, 1, 7, [1], [1], [], {})], 0, {})],
        cluster_authorized_operations=0,
        tags={},
    )


@pytest.mark.parametrize("operation", ["fetch", "commit"])
async def test_metadata_refresh_fences_recreated_topic_without_an_offset_error(mock_aiokafka, operation) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    consumer = mock_aiokafka.return_value
    consumer._client.send.return_value = _identity_metadata(adapter.topic, UUID(int=1))
    await adapter.observe_source_identity(expected_epoch=adapter.epoch)
    adapter._metadata_changed()
    consumer._client.send.return_value = _identity_metadata(adapter.topic, UUID(int=2))
    try:
        with pytest.raises(KafkaSourceIdentityError, match="source replacement"):
            if operation == "fetch":
                await adapter.fetch([0], _fetch_context(), expected_epoch=adapter.epoch, max_records=1, timeout_ms=1)
            else:
                await adapter.commit({0: 42}, expected_epoch=adapter.epoch)
        consumer.getmany.assert_not_awaited()
        consumer.commit.assert_not_awaited()
    finally:
        await adapter.stop()


async def test_topic_loss_without_topic_ids_requires_explicit_replacement(mock_aiokafka) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    consumer = mock_aiokafka.return_value
    consumer._client.send.return_value = MetadataResponse_v0([], [(0, adapter.topic, [(0, 0, 1, [1], [1])])])
    await adapter.observe_source_identity(expected_epoch=adapter.epoch)
    adapter._note_topic_missing()
    try:
        with pytest.raises(KafkaSourceIdentityError, match="source replacement"):
            await adapter.commit({0: 42}, expected_epoch=adapter.epoch)
        consumer.commit.assert_not_awaited()
    finally:
        await adapter.stop()


async def test_unchanged_source_resumes_after_metadata_refresh(mock_aiokafka) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    consumer = mock_aiokafka.return_value
    consumer._client.send.return_value = _identity_metadata(adapter.topic, UUID(int=1))
    await adapter.observe_source_identity(expected_epoch=adapter.epoch)
    adapter._metadata_changed()
    try:
        assert (
            await adapter.fetch([0], _fetch_context(), expected_epoch=adapter.epoch, max_records=1, timeout_ms=1) == {}
        )
        await adapter.commit({0: 42}, expected_epoch=adapter.epoch)
        assert consumer._client.send.await_count == 2
        consumer.commit.assert_awaited_once()
    finally:
        await adapter.stop()


@pytest.mark.anyio
async def test_metadata_observes_full_topic_and_added_partitions(mock_aiokafka: MagicMock) -> None:
    """Membership is refreshed independently of assignment and without moving offsets."""
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {1})
    consumer = mock_aiokafka.return_value
    epoch = adapter.epoch
    observations = []
    for count in (3, 4):
        consumer._client.send.return_value = MetadataResponseV10(
            throttle_time_ms=0,
            brokers=[],
            cluster_id="cluster-A",
            controller_id=1,
            topics=[
                (
                    0,
                    adapter.topic,
                    UUID(int=1),
                    False,
                    [(0, partition, 1, 7, [1], [1], [], {}) for partition in range(count)],
                    0,
                    {},
                )
            ],
            cluster_authorized_operations=0,
            tags={},
        )
        result = await adapter.observe_source_identity(expected_epoch=epoch)
        assert result.partitions.status == PartitionSetStatus.VERIFIED
        assert result.partitions.partition_ids == tuple(range(count))
        assert result.assignment_epoch == epoch
        observations.append(result)
    assert observations[0].partitions.partition_ids == (0, 1, 2)
    assert consumer._client.send.await_count == 2
    assert adapter.assignment == frozenset({1})
    for call in consumer._client.send.call_args_list:
        node, request = call.args
        assert node == 1
        assert isinstance(request, SourceMetadataRequest)
        assert request.prepare({3: (0, 10)}).to_object()["allow_auto_topic_creation"] is False
    consumer.seek.assert_not_called()
    consumer.commit.assert_not_awaited()
    consumer.getmany.assert_not_awaited()
    await adapter.stop()


@pytest.mark.anyio
@pytest.mark.parametrize(
    "error", [KafkaError("password=s3cret"), ValueError("password=s3cret"), IndexError("password=s3cret")]
)
async def test_failed_metadata_io_still_rejects_stale_epoch(mock_aiokafka: MagicMock, error: Exception) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    listener = await _start_with_partitions(adapter, mock_aiokafka, {0})
    epoch = adapter.epoch

    async def revoked(*args: object) -> None:
        await listener.on_partitions_revoked({TopicPartition(adapter.topic, 0)})
        raise error

    mock_aiokafka.return_value._client.send.side_effect = revoked
    with pytest.raises(StaleEpochError):
        await adapter.observe_source_identity(expected_epoch=epoch)
    await adapter.stop()


@pytest.mark.anyio
@pytest.mark.parametrize(
    "topics",
    [
        [(0,)],
        [(0, "events.test", [(0, 0)])],
        [(0, "events.test", [(0, 0, 1, [1], [1]), (0,)])],
    ],
)
async def test_short_metadata_rows_return_sanitized_uncertain_evidence(
    mock_aiokafka: MagicMock, topics: list[tuple[object, ...]]
) -> None:
    """Real schema traversal can fail before membership validation runs."""
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, {0})
    mock_aiokafka.return_value._client.send.return_value = MetadataResponse_v0(brokers=[], topics=topics)
    result = await adapter.observe_source_identity(expected_epoch=adapter.epoch)
    assert result.partitions.status == PartitionSetStatus.UNCERTAIN
    assert result.partitions.partition_ids is None
    assert result.partitions.error == "invalid metadata response"
    await adapter.stop()


@pytest.mark.anyio
async def test_identity_observation_uses_authenticated_transport_without_granting_ownership(
    mock_aiokafka: MagicMock,
) -> None:
    adapter = KafkaPartitionConsumer(_connection(), _source_config())
    await _start_with_partitions(adapter, mock_aiokafka, set())
    consumer = mock_aiokafka.return_value
    consumer._client.send.return_value = MetadataResponseV10(
        throttle_time_ms=0,
        brokers=[],
        cluster_id="cluster-A",
        controller_id=1,
        topics=[(0, adapter.topic, UUID(int=1), False, [], 0, {})],
        cluster_authorized_operations=0,
        tags={},
    )
    result = await adapter.observe_source_identity(expected_epoch=adapter.epoch)
    assert result.assignment_epoch == adapter.epoch
    assert result.topic == adapter.topic
    assert result.cluster_id.value == "cluster-A"
    assert result.topic_id.status == IdentityStatus.VERIFIED
    node, request = consumer._client.send.call_args.args
    assert node == 1
    assert isinstance(request, SourceMetadataRequest)
    assert request.topic == adapter.topic
    assert adapter.assignment == frozenset()
    consumer.seek.assert_not_called()
    consumer.commit.assert_not_awaited()
    await adapter.stop()


@pytest.mark.anyio
async def test_installed_aiokafka_metadata_transport_contract() -> None:
    """Guard the private client boundary against changes in the pinned dependency."""
    connection = _connection().model_copy(update={"ssl_context": ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)})
    adapter = KafkaPartitionConsumer(connection, _source_config())
    # Keep real consumer construction/subscription/cleanup; prevent network startup.
    with patch.object(AIOKafkaConsumer, "start", new_callable=AsyncMock):
        await adapter.start()
    try:
        consumer = adapter._consumer
        assert isinstance(consumer, AIOKafkaConsumer)
        client = consumer._client
        assert isinstance(client, AIOKafkaClient)
        assert isinstance(client, KafkaPolicyClient)
        response = MetadataResponse_v0(brokers=[], topics=[(0, adapter.topic, [(0, 0, 1, [1], [1])])])
        with (
            patch.object(client, "get_random_node", autospec=True, return_value=1),
            patch.object(client, "send", autospec=True, return_value=response) as send,
        ):
            result = await adapter.observe_source_identity(expected_epoch=adapter.epoch)
        assert result.partitions.status == PartitionSetStatus.VERIFIED
        assert result.partitions.partition_ids == (0,)
        node, request = send.call_args.args
        assert node == 1
        assert isinstance(request, SourceMetadataRequest)
        assert request.topic == adapter.topic
    finally:
        await adapter.stop()
