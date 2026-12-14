"""Unit tests for async activity completion methods in TemporalExecutionService."""

import json
from unittest.mock import AsyncMock, Mock

import pytest
from temporalio.service import RPCError, RPCStatusCode

from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import TemporalExecutionService


def _make_rpc_error(message: str) -> RPCError:
    return RPCError(message, status=RPCStatusCode.NOT_FOUND, raw_grpc_status=b"")


def _make_completed_workflow_error() -> RPCError:
    return RPCError("workflow execution already completed", status=RPCStatusCode.NOT_FOUND, raw_grpc_status=b"")


def _make_service() -> tuple[TemporalExecutionService, Mock]:
    """Create a TemporalExecutionService with mocked client."""
    mock_client = Mock()
    service = TemporalExecutionService(mock_client, "test-queue")
    return service, mock_client


class TestCompleteAsyncActivity:
    """Tests for TemporalExecutionService.complete_async_activity."""

    @pytest.mark.asyncio
    async def test_completes_activity_with_result(self) -> None:
        """Test that complete calls handle.complete with the result."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_client.get_async_activity_handle.return_value = mock_handle

        await service.complete_async_activity("wf-123", "node-1", {"output": {"status": "ok"}})

        mock_client.get_async_activity_handle.assert_called_once_with(
            workflow_id="wf-123",
            run_id=None,
            activity_id="node-1",
        )
        mock_handle.complete.assert_called_once_with({"output": {"status": "ok"}})

    @pytest.mark.asyncio
    async def test_idempotent_on_not_found(self) -> None:
        """Test that RPCError with 'not found' is treated as a no-op."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_handle.complete.side_effect = _make_rpc_error("activity not found")
        mock_client.get_async_activity_handle.return_value = mock_handle

        await service.complete_async_activity("wf-123", "node-1", {"output": {}})

    @pytest.mark.asyncio
    async def test_idempotent_on_completed_workflow(self) -> None:
        """Test that a completed Temporal workflow does not cause callback retries."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_handle.complete.side_effect = _make_completed_workflow_error()
        mock_client.get_async_activity_handle.return_value = mock_handle

        await service.complete_async_activity("wf-123", "node-1", {"output": {}})

    @pytest.mark.asyncio
    async def test_raises_on_other_rpc_error(self) -> None:
        """Test that non-'not found' RPCError is re-raised."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_handle.complete.side_effect = RPCError(
            "connection refused",
            status=RPCStatusCode.UNAVAILABLE,
            raw_grpc_status=b"",
        )
        mock_client.get_async_activity_handle.return_value = mock_handle

        with pytest.raises(RPCError, match="connection refused"):
            await service.complete_async_activity("wf-123", "node-1", {"output": {}})


class TestAsyncActivityHeartbeat:
    """Tests for reading and writing async activity heartbeat details."""

    @pytest.mark.asyncio
    async def test_reads_heartbeat_details_from_pending_activity(self) -> None:
        service, mock_client = _make_service()
        pending_activity = Mock()
        pending_activity.activity_id = "node-1"
        payload = Mock()
        payload.data = json.dumps({"partial_output": {"complete_percentage": 20}}).encode()
        pending_activity.heartbeat_details.payloads = [payload]
        description = Mock()
        description.raw_description.pending_activities = [pending_activity]
        workflow_handle = Mock()
        workflow_handle.describe = AsyncMock(return_value=description)
        mock_client.get_workflow_handle.return_value = workflow_handle

        details = await service.get_async_activity_heartbeat_details("wf-123", "node-1")

        assert details == {"partial_output": {"complete_percentage": 20}}
        mock_client.get_workflow_handle.assert_called_once_with("wf-123")
        workflow_handle.describe.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_heartbeats_async_activity_details(self) -> None:
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_client.get_async_activity_handle.return_value = mock_handle
        details = {"partial_output": {"complete_percentage": 40}}

        recorded = await service.heartbeat_async_activity("wf-123", "node-1", details)

        assert recorded is True
        mock_client.get_async_activity_handle.assert_called_once_with(
            workflow_id="wf-123",
            run_id=None,
            activity_id="node-1",
        )
        mock_handle.heartbeat.assert_awaited_once_with(details)

    @pytest.mark.asyncio
    async def test_returns_false_when_async_activity_is_already_closed(self) -> None:
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_handle.heartbeat.side_effect = _make_rpc_error("activity not found")
        mock_client.get_async_activity_handle.return_value = mock_handle

        recorded = await service.heartbeat_async_activity("wf-123", "node-1", {})

        assert recorded is False


class TestFailAsyncActivity:
    """Tests for TemporalExecutionService.fail_async_activity."""

    @pytest.mark.asyncio
    async def test_fails_activity_with_error(self) -> None:
        """Test that fail calls handle.fail with the error."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_client.get_async_activity_handle.return_value = mock_handle

        error = RuntimeError("agent crashed")
        await service.fail_async_activity("wf-123", "node-1", error)

        mock_client.get_async_activity_handle.assert_called_once_with(
            workflow_id="wf-123",
            run_id=None,
            activity_id="node-1",
        )
        mock_handle.fail.assert_called_once_with(error)

    @pytest.mark.asyncio
    async def test_idempotent_on_not_found(self) -> None:
        """Test that RPCError with 'not found' is treated as a no-op."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_handle.fail.side_effect = _make_rpc_error("activity not found")
        mock_client.get_async_activity_handle.return_value = mock_handle

        await service.fail_async_activity("wf-123", "node-1", RuntimeError("err"))

    @pytest.mark.asyncio
    async def test_idempotent_on_completed_workflow(self) -> None:
        """Test that a completed Temporal workflow does not cause callback retries."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_handle.fail.side_effect = _make_completed_workflow_error()
        mock_client.get_async_activity_handle.return_value = mock_handle

        await service.fail_async_activity("wf-123", "node-1", RuntimeError("err"))

    @pytest.mark.asyncio
    async def test_raises_on_other_rpc_error(self) -> None:
        """Test that non-'not found' RPCError is re-raised."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_handle.fail.side_effect = RPCError(
            "connection refused",
            status=RPCStatusCode.UNAVAILABLE,
            raw_grpc_status=b"",
        )
        mock_client.get_async_activity_handle.return_value = mock_handle

        with pytest.raises(RPCError, match="connection refused"):
            await service.fail_async_activity("wf-123", "node-1", RuntimeError("err"))


class TestReportCancellationAsyncActivity:
    """Tests for TemporalExecutionService.report_cancellation_async_activity."""

    @pytest.mark.asyncio
    async def test_reports_cancellation(self) -> None:
        """Test that cancellation is reported to the async activity handle."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_client.get_async_activity_handle.return_value = mock_handle

        await service.report_cancellation_async_activity("wf-123", "node-1")

        mock_client.get_async_activity_handle.assert_called_once_with(
            workflow_id="wf-123",
            run_id=None,
            activity_id="node-1",
        )
        mock_handle.report_cancellation.assert_called_once_with()

    @pytest.mark.asyncio
    async def test_idempotent_on_completed_workflow(self) -> None:
        """Test that a completed Temporal workflow does not cause callback retries."""
        service, mock_client = _make_service()
        mock_handle = AsyncMock()
        mock_handle.report_cancellation.side_effect = _make_completed_workflow_error()
        mock_client.get_async_activity_handle.return_value = mock_handle

        await service.report_cancellation_async_activity("wf-123", "node-1")
