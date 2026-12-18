"""Lifecycle races must not masquerade as process-wide database outages."""

from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, Mock
from uuid import uuid4

import pytest
from sqlalchemy.exc import OperationalError
from sqlmodel import select

from syntara.eventstreams.core.deduplication import DeliveryIdentity
from syntara.eventstreams.core.envelope import RawEvent, WorkflowEventEnvelope
from syntara.eventstreams.core.preparation import PreparedExecution
from syntara.eventstreams.core.processing import HeldRecord
from syntara.eventstreams.models.handoff import EventSourceHandoff
from syntara.eventstreams.models.subscription_snapshot import SubscriptionSnapshot
from syntara.eventstreams.services.execution_preparation_service import EventExecutionPreparationService
from syntara.eventstreams.services.record_processing_service import EventRecordProcessingService
from syntara.eventstreams.services.subscription_service import lock_source_lifecycle
from syntara.eventstreams.services.worker_gate import EventWorkerGate
from syntara.workflows.models.workflow import Workflow
from tests.integration.eventstreams import test_execution_scheduling
from tests.integration.eventstreams.test_execution_preparation import envelope

pytestmark = pytest.mark.integration
preparation_context = test_execution_scheduling.preparation_context
scheduling_context = test_execution_scheduling.scheduling_context


def _open_gate(
    snapshot: SubscriptionSnapshot, other: SubscriptionSnapshot, monkeypatch: pytest.MonkeyPatch
) -> tuple[EventWorkerGate, Mock]:
    """Confirm a healthy shared gate before injecting one source's admission race."""
    placement = MagicMock()
    placement.authority.return_value.is_current.return_value = True
    gate = EventWorkerGate(placement, clock=lambda: 1.0)
    gate.membership_confirmed(100.0, generation=gate.generation)
    assert gate.reconciled([snapshot, other], set(), generation=gate.generation, started=1.0)
    database_failed = Mock(wraps=gate.database_failed)
    monkeypatch.setattr(gate, "database_failed", database_failed)
    return gate, database_failed


@pytest.mark.parametrize("change", ["pause", "retire", "revision", "unpublish", "generation", "storage"])
async def test_admission_race_only_closes_database_gate_on_storage_failure(
    scheduling_context, monkeypatch, change
) -> None:
    context = scheduling_context
    snapshot = context.delivery.snapshot
    other = snapshot.model_copy(update={"source_id": uuid4(), "subscription_id": uuid4()})
    gate, database_failed = _open_gate(snapshot, other, monkeypatch)
    processing = EventRecordProcessingService(
        context.delivery.session_factory,
        EventExecutionPreparationService(context.delivery.session_factory),
        context.admission,
        gate=gate,
    )
    original = processing._preparation.prepare_delivery

    async def prepare_then_change(
        candidate_snapshot: SubscriptionSnapshot,
        identity: DeliveryIdentity,
        candidate: WorkflowEventEnvelope,
        *,
        payload_validated: bool = False,
    ) -> PreparedExecution:
        prepared = await original(candidate_snapshot, identity, candidate, payload_validated=payload_validated)
        assert isinstance(prepared, PreparedExecution)
        if change == "storage":
            monkeypatch.setattr(
                context.admission,
                "_reserve",
                AsyncMock(side_effect=OperationalError("unavailable", {}, RuntimeError("offline"))),
            )
            return prepared
        async with context.delivery.session_factory() as session, session.begin():
            lifecycle = await lock_source_lifecycle(session, snapshot.source_id)
            assert lifecycle is not None
            subscription, source = lifecycle
            workflow = await session.get(Workflow, snapshot.workflow_id)
            assert workflow is not None
            if change == "pause":
                subscription.paused = True
            elif change == "retire":
                subscription.retired = True
                source.retired_at = datetime.now(UTC)
            elif change == "revision":
                subscription.configuration_revision += 1
            elif change == "generation":
                subscription.active_source_generation += 1
            else:
                workflow.is_enabled = False
                workflow.published_version_id = None
        return prepared

    monkeypatch.setattr(processing._preparation, "prepare_delivery", prepare_then_change)
    event = RawEvent(value=b'{"count":2}', source_metadata=(await envelope(context.delivery)).source_metadata)
    assert await processing.admission_eligible(snapshot)
    result = await processing.process(snapshot, context.prepared.identity, event)
    assert isinstance(result, HeldRecord)
    if change == "storage":
        assert result.reason == "storage_unavailable"
        database_failed.assert_called_once()
        assert not gate.resolution_open(other)
        return
    assert result.reason == "admission_closed"
    assert not await processing.admission_eligible(snapshot)
    database_failed.assert_not_called()
    assert gate.scheduling_open
    assert gate.resolution_open(other)
    assert context.temporal.starts == []
    async with context.delivery.session_factory() as session:
        assert not (await session.exec(select(EventSourceHandoff))).all()
