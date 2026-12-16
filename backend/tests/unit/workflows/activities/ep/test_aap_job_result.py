"""Unit tests for AAP job result projection and failure audit events."""

from unittest.mock import patch
from uuid import uuid4

import pytest

from syntara.workflow_runtime.engines.temporal.activities.ep import aap_job_result


@pytest.mark.parametrize(
    ("result", "expected_message"),
    [
        ({"job_id": "not-an-integer", "job_status": "successful"}, "invalid AAP job result"),
        ({"job_status": "successful"}, "without a job ID"),
        ({"job_id": 12}, "without a recognized terminal status"),
        ({"job_id": 12, "job_status": "running"}, "without a recognized terminal status"),
    ],
)
def test_project_rejects_invalid_job_results(result: dict[str, object], expected_message: str) -> None:
    projection = aap_job_result.project_aap_job_result(
        result,
        execution_uuid=uuid4(),
        template_id=4,
        template_name="deploy",
        actor_id=None,
        base_url="https://aap.example.com",
        output_config=None,
        duration_ms=0,
    )

    assert projection.error is not None
    assert projection.error.type == "ExecutionPlaneProtocolError"
    assert expected_message in projection.error.message
    assert projection.result_payload == {}


@pytest.mark.parametrize(
    ("result", "terminal_state", "expected_status", "expected_job_id", "expected_job_url", "expected_error"),
    [
        (None, "failed", "error", None, None, "fallback failure"),
        (
            {
                "output": {"job_id": 23, "job_url": "https://aap.example.com/jobs/23", "job_status": "failed"},
                "error_type": "ExecutionPlaneRejected",
                "error": "launch rejected",
            },
            "cancelled",
            "failed",
            23,
            "https://aap.example.com/jobs/23",
            "launch rejected",
        ),
        ({"output": {"job_id": "23", "job_url": 23}}, "cancelled", "canceled", None, None, "fallback failure"),
    ],
)
def test_terminal_failure_emits_safe_job_details(
    result: dict[str, object] | None,
    terminal_state: str,
    expected_status: str,
    expected_job_id: int | None,
    expected_job_url: str | None,
    expected_error: str,
) -> None:
    execution_id = uuid4()
    actor_id = uuid4()

    with patch.object(aap_job_result, "emit_failed") as emit_failed:
        aap_job_result.emit_aap_job_terminal_failure(
            result,
            execution_uuid=execution_id,
            template_id=4,
            actor_id=actor_id,
            duration_ms=125,
            cancelled=terminal_state == "cancelled",
            fallback_message="fallback failure",
        )

    emit_failed.assert_called_once_with(
        execution_id,
        4,
        job_status=expected_status,
        duration_ms=125,
        node_type="aap_job_template",
        job_id=expected_job_id,
        job_url=expected_job_url,
        error_type=("ExecutionPlaneRejected" if result and result.get("error_type") else None),
        error_message=expected_error,
        actor_id=actor_id,
    )
