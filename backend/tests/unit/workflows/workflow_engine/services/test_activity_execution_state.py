"""Tests for execution state telemetry helpers."""

from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from syntara.workflow_runtime.engines.temporal.services.activity_execution_state import _duration_ms


def test_duration_ms_logs_when_completion_precedes_start() -> None:
    """A reversed timestamp pair is omitted and logged for clock-skew diagnosis."""
    started_at = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
    completed_at = started_at - timedelta(milliseconds=1)

    with patch("syntara.workflow_runtime.engines.temporal.services.activity_execution_state.logger.debug") as debug:
        assert _duration_ms(started_at, completed_at) is None

    debug.assert_called_once_with(
        "Ignoring sub-workflow duration with completion before start",
        started_at=started_at.isoformat(),
        completed_at=completed_at.isoformat(),
    )
