"""Publish one frozen JSON record and report broker acknowledgment or uncertainty."""

import asyncio
import contextlib
import hashlib
import json
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from pydantic import ValidationError
from sqlalchemy.exc import OperationalError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.credentials.lib.preseed import MTLS_CLIENT_IDENTITY_TYPE_NAME
from syntara.integrations.adapters.kafka import KafkaAdapter
from syntara.integrations.lib.kafka_producer import create_kafka_publish_producer
from syntara.integrations.models.integration_configuration import KafkaConfiguration
from syntara.metrics.dependencies import get_metrics_recorder
from syntara.metrics.kafka import kafka_error_class, kafka_size_bucket, kafka_transport
from syntara.metrics.types import MetricType
from syntara.workflow_core.models import ActivityName, KafkaPublishOutput
from syntara.workflow_runtime.engines.models.kafka_publish import (
    KAFKA_PUBLISH_HEARTBEAT_SECONDS,
    KAFKA_PUBLISH_MAX_RECORD_BYTES,
    KAFKA_PUBLISH_REQUEST_TIMEOUT_MS,
    KafkaPublishParameters,
)
from syntara.workflow_runtime.engines.temporal.activities.common import HEARTBEAT_STOP_MONITOR
from syntara.workflow_runtime.engines.temporal.activities.kafka_publish_connection import (
    MTLS_PUBLISH_REVISION_PREFIX,
    _session_factory,
    current_publish_resources,
)
from syntara.workflow_runtime.engines.temporal.activities.kafka_publish_errors import (
    classify_publish_error,
    fail_publish,
    publish_failure,
)
from syntara.workflow_runtime.engines.temporal.constants import ENGINE_TIMEOUT_SECONDS_KEY
from syntara.workflow_runtime.engines.temporal.services.kafka_publish_message import compile_publish_message
from syntara.workflow_runtime.engines.temporal.services.kafka_publish_pool import (
    ProducerEntry,
    PublishSend,
    get_kafka_publish_pool,
)


@dataclass(repr=False)
class _Attempt:
    prior_uncertainty: bool
    send: PublishSend | None = None
    entry: ProducerEntry | None = None
    waiting_for_capacity: bool = False
    cold: bool = False
    transport: str = "unknown"
    size_bucket: str = "unknown"

    @property
    def uncertain(self) -> bool:
        return self.prior_uncertainty or (self.send is not None and self.send.may_have_delivered)


async def _heartbeat(attempt: _Attempt) -> None:
    while True:
        activity.heartbeat(
            {
                HEARTBEAT_STOP_MONITOR: True,
                "delivery_status": "unconfirmed" if attempt.uncertain else "not_sent",
            }
        )
        await asyncio.sleep(KAFKA_PUBLISH_HEARTBEAT_SECONDS)


def _producer_options(config: KafkaConfiguration, credentials: dict[str, Any]) -> dict[str, Any]:
    options = KafkaAdapter(config).connection_options(credentials, timeout_seconds=10)
    options.update(
        bootstrap_servers=list(config.bootstrap_servers),
        client_id="syntara-kafka-publish",
        acks="all",
        enable_idempotence=True,
        max_request_size=KAFKA_PUBLISH_MAX_RECORD_BYTES,
        request_timeout_ms=KAFKA_PUBLISH_REQUEST_TIMEOUT_MS,
        max_batch_size=16_384,
        retry_backoff_ms=100,
        linger_ms=0,
        compression_type=None,
    )
    return options


def _reuse_profile(config: KafkaConfiguration, options: dict[str, Any]) -> str:
    fields = (
        "acks",
        "enable_idempotence",
        "max_request_size",
        "request_timeout_ms",
        "max_batch_size",
        "retry_backoff_ms",
        "linger_ms",
        "compression_type",
    )
    profile = {"connection": config.model_dump(mode="json"), "producer": {key: options[key] for key in fields}}
    return hashlib.sha256(json.dumps(profile, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


async def _recheck_connection(
    parameters: KafkaPublishParameters, config: KafkaConfiguration, project_id: str, prepared_revision: str
) -> None:
    has_versioned_mtls_revision = prepared_revision.startswith(MTLS_PUBLISH_REVISION_PREFIX)
    async with _session_factory() as session:
        current, revision, credential_type_name = await current_publish_resources(
            session, parameters, project_id, legacy_mtls_revision=not has_versioned_mtls_revision
        )
    checks_identity = has_versioned_mtls_revision or credential_type_name == MTLS_CLIENT_IDENTITY_TYPE_NAME
    identity_changed = checks_identity and revision != prepared_revision
    if identity_changed or current.model_dump(mode="json") != config.model_dump(mode="json"):
        fail_publish("kafka_connection_settings_changed")


async def _publish_once(
    input_config: dict[str, Any], output_config: dict[str, str] | None, project_id: str, attempt: _Attempt
) -> dict[str, Any]:
    parameters = KafkaPublishParameters.model_validate(
        {key: value for key, value in input_config.items() if not key.startswith("_")}
    )
    value, key, headers, size = compile_publish_message(parameters, cloudevents=input_config.get("_kafka_cloudevents"))
    config = KafkaConfiguration.model_validate(input_config["_resolved_integration"])
    recorder = get_metrics_recorder()
    attempt.size_bucket = kafka_size_bucket(size)
    labels = {"size_bucket": attempt.size_bucket, "cloudevents": "true" if parameters.cloudevents_mode else "false"}
    recorder.record(MetricType.KAFKA_PUBLISH_RECORD_SIZE, size, unit="bytes", labels=labels)
    recorder.record(MetricType.KAFKA_PUBLISH_PAYLOAD_SIZE, len(value), unit="bytes", labels=labels)
    prepared_revision = input_config["_kafka_revision"]
    attempt.transport = kafka_transport(
        config.security_protocol,
        config.sasl_mechanism,
        custom_ca=bool(config.ca_certificate),
        mtls=prepared_revision.startswith(MTLS_PUBLISH_REVISION_PREFIX),
    )
    await _recheck_connection(parameters, config, project_id, prepared_revision)
    options = _producer_options(config, input_config["_resolved_credentials"]["extra_vars"])
    identity = f"{parameters.integration_id}:{parameters.credential_id}"
    reuse_key = f"{identity}:{prepared_revision}:{_reuse_profile(config, options)}"
    pool = get_kafka_publish_pool()

    async def before_send() -> None:
        attempt.waiting_for_capacity = False
        await _recheck_connection(parameters, config, project_id, prepared_revision)

    def admitted(entry: ProducerEntry) -> None:
        attempt.entry = entry
        attempt.cold = entry.ready is not None and not entry.ready.done()
        attempt.waiting_for_capacity = False

    attempt.waiting_for_capacity = True
    async with pool.acquire(
        reuse_key,
        identity,
        lambda: create_kafka_publish_producer(**options),
        on_admission=admitted,
        transport=attempt.transport,
        credential_revision=prepared_revision,
    ) as entry:
        attempt.waiting_for_capacity = True
        attempt.send = await pool.submit(
            entry, parameters.topic, value, key, headers, size, before_send=before_send, cold=attempt.cold
        )
        attempt.waiting_for_capacity = False
        if attempt.send.task is None:
            fail_publish("kafka_producer_failed", uncertain=True)
        metadata = await asyncio.shield(attempt.send.task)
    return {
        "output": KafkaPublishOutput(
            topic=metadata.topic,
            partition=metadata.partition,
            offset=str(metadata.offset) if metadata.offset is not None and metadata.offset >= 0 else None,
            timestamp_ms=metadata.timestamp if metadata.timestamp is not None and metadata.timestamp >= 0 else None,
        ).dump(output_config)
    }


def _attempt_seconds(input_config: dict[str, Any]) -> float:
    deadline = datetime.fromisoformat(input_config["_kafka_publish_deadline"])
    remaining = (deadline - datetime.now(UTC)).total_seconds()
    seconds = min(float(input_config[ENGINE_TIMEOUT_SECONDS_KEY]), remaining - 0.1)
    if seconds <= 0:
        fail_publish("kafka_timeout")
    return seconds


@activity.defn(name=ActivityName.KAFKA_PUBLISH)
async def execute_kafka_publish_activity(
    input_config: dict[str, Any], output_config: dict[str, str] | None, project_id: str
) -> dict[str, Any]:
    """Use a frozen secret across Temporal attempts; never rerender message data."""
    retry = activity.info().attempt > 1
    attempt = _Attempt(prior_uncertainty=retry)
    recorder = get_metrics_recorder()
    labels = {"result": "success", "error_class": "none", "size_bucket": "unknown"}
    if retry:
        recorder.record(MetricType.KAFKA_RETRY, 1, unit="count", labels={"operation": "publish", "phase": "temporal"})
    with recorder.time(MetricType.KAFKA_PUBLISH_ATTEMPT_DURATION, labels=labels):
        try:
            return await _execute_attempt(input_config, output_config, project_id, attempt)
        except asyncio.CancelledError:
            labels.update(result="cancelled", error_class="cancelled")
            raise
        except ApplicationError as exc:
            labels.update(result="failure", error_class=kafka_error_class(exc.type or ""))
            raise
        finally:
            labels["size_bucket"] = attempt.size_bucket


async def _execute_attempt(
    input_config: dict[str, Any], output_config: dict[str, str] | None, project_id: str, attempt: _Attempt
) -> dict[str, Any]:
    heartbeat = asyncio.create_task(_heartbeat(attempt))
    try:
        async with asyncio.timeout(_attempt_seconds(input_config)):
            return await _publish_once(input_config, output_config, project_id, attempt)
    except asyncio.CancelledError:
        # Retain send ownership and report certainty while keeping cancellation
        # in the normal Temporal cancellation path.
        activity.heartbeat({"delivery_status": "unconfirmed" if attempt.uncertain else "not_sent"})
        if attempt.send is not None:
            attempt.send.cancel_before_enqueue()
        raise
    except ApplicationError as exc:
        code = exc.type if exc.type is not None and exc.type.startswith("kafka_") else "kafka_invalid_reference"
        fail_publish(code, uncertain=attempt.uncertain, retryable=not exc.non_retryable)
    except (ValidationError, ValueError, TypeError, KeyError):
        fail_publish("kafka_invalid_message", uncertain=attempt.uncertain)
    except Exception as exc:  # noqa: BLE001 - sanitize unknown SDK/driver errors without exposing their contents
        if isinstance(exc, TimeoutError) and attempt.send is not None:
            attempt.send.cancel_before_enqueue()
        code, retryable, fatal = classify_publish_error(exc)
        if isinstance(exc, TimeoutError) and attempt.waiting_for_capacity:
            code, retryable = "kafka_capacity_unavailable", True
        if isinstance(exc, OperationalError):
            code, retryable = "kafka_connection_failed", True
        if fatal and attempt.entry is not None:
            get_kafka_publish_pool().retire(attempt.entry)
        error = publish_failure(code, uncertain=attempt.uncertain, retryable=retryable)
        raise error from None
    finally:
        heartbeat.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await heartbeat
