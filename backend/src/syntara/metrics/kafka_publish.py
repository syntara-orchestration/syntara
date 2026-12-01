"""Emit Publish observations that are only known to the workflow dispatcher."""

from __future__ import annotations

from asyncio import CancelledError
from contextlib import suppress
from typing import Any

from temporalio import workflow
from temporalio.exceptions import ActivityError, ApplicationError

from syntara.metrics.dependencies import get_metrics_recorder
from syntara.metrics.kafka import kafka_error_class, kafka_transport
from syntara.metrics.types import MetricType


def record_publish_invocation(
    prepared: dict[str, Any], sizes: dict[str, int], size_bucket: str, failure: BaseException | None
) -> None:
    """Record numeric samples without emitting on Temporal replay."""
    if not workflow.in_workflow() or workflow.unsafe.is_replaying():
        return
    # Observation failures cannot change a workflow command or hide its error.
    with workflow.unsafe.sandbox_unrestricted(), suppress(Exception):
        recorder = get_metrics_recorder()
        for phase, size in sizes.items():
            recorder.record(
                MetricType.KAFKA_PUBLISH_TEMPORAL_ARGUMENT_SIZE,
                size,
                unit="bytes",
                labels={"size_bucket": size_bucket, "phase": phase},
            )
        error_code = _publish_error_code(failure)
        config = prepared.get("_resolved_integration", {})
        recorder.record(
            MetricType.KAFKA_PUBLISH_STATUS,
            1,
            unit="count",
            labels={
                "result": "failure" if error_code else "success",
                "error_class": kafka_error_class(error_code) if error_code else "none",
                "transport": kafka_transport(
                    config.get("security_protocol", ""),
                    config.get("sasl_mechanism"),
                    custom_ca=bool(config.get("ca_certificate")),
                    mtls=str(prepared.get("_kafka_revision", "")).startswith("mtls-v2:"),
                ),
                "phase": "invocation",
            },
        )


def _publish_error_code(failure: BaseException | None) -> str:
    if failure is None:
        return ""
    if isinstance(failure, CancelledError):
        return "kafka_cancelled"
    cause = failure.cause if isinstance(failure, ActivityError) else failure
    if isinstance(cause, ApplicationError) and cause.type:
        return cause.type
    return "kafka_unexpected_error"
