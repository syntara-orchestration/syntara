"""Start the stable Temporal identity, then persist the normal Execution."""

from collections.abc import Callable
from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import delete
from sqlalchemy.exc import SQLAlchemyError
from sqlmodel import col
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.constants import EventSchedulingDefaults
from syntara.eventstreams.core.deduplication import DeliveryIdentity, TemporalAcceptance
from syntara.eventstreams.core.handler import (
    BlockedDelivery,
    EventLaunchError,
    ResolvedDelivery,
    RetryDelivery,
    SchedulingFailureCode,
    WorkflowLauncher,
)
from syntara.eventstreams.core.preparation import PreparedExecution
from syntara.eventstreams.models.handoff import EventSourceHandoff
from syntara.eventstreams.services.execution_store import EventExecutionStore
from syntara.eventstreams.services.lifecycle_admission import lifecycle_admissible
from syntara.eventstreams.services.subscription_service import lock_source_lifecycle
from syntara.eventstreams.services.worker_resources import EventWorkerResources
from syntara.metrics.kafka_trigger import kafka_stage, kafka_trigger_accepted
from syntara.workflows.models.workflow import Workflow

type SchedulingResult = ResolvedDelivery | RetryDelivery | BlockedDelivery
_STORAGE_ERRORS = (SQLAlchemyError, OSError, TimeoutError)


class EventAdmissionService:
    """Keep database transactions separate from finite Temporal requests."""

    def __init__(
        self,
        session_factory: Callable[..., AsyncSession],
        launcher: WorkflowLauncher,
        *,
        resources: EventWorkerResources | None = None,
    ) -> None:
        """Receive process-owned dependencies without retaining a session."""
        self._sessions = session_factory
        self._launcher = launcher
        self._resources = resources

    def _storage_failed(self) -> BlockedDelivery:
        if self._resources is not None:
            self._resources.database_failed()
        return BlockedDelivery(error_code=SchedulingFailureCode.STORAGE_UNAVAILABLE)

    @staticmethod
    def _failure(failure: EventLaunchError) -> RetryDelivery | BlockedDelivery:
        if not failure.transient:
            return BlockedDelivery(error_code=failure.code, start_rejected=failure.start_rejected)
        return RetryDelivery(
            error_code=failure.code,
            next_attempt_at=datetime.now(UTC) + timedelta(seconds=EventSchedulingDefaults.MAX_BACKOFF_SECONDS),
            circuit_open=False,
            start_rejected=failure.start_rejected,
        )

    async def lookup_execution(self, identity: DeliveryIdentity) -> SchedulingResult | None:
        """Reuse a retained Execution without making a preliminary Temporal call."""
        try:
            with kafka_stage("execution_lookup"):
                return await self._lookup_execution(identity)
        except _STORAGE_ERRORS:
            return self._storage_failed()
        except (TypeError, ValueError):
            return BlockedDelivery(error_code=SchedulingFailureCode.EVIDENCE_MISMATCH)

    async def _lookup_execution(self, identity: DeliveryIdentity) -> SchedulingResult | None:
        async with self._sessions() as session, session.begin():
            terminal = await EventExecutionStore(session).lookup(identity)
            if terminal is not None:
                await self._settle(session, identity.execution_id)
        return ResolvedDelivery(terminal=terminal) if terminal is not None else None

    async def recover_accepted(self, identity: DeliveryIdentity) -> SchedulingResult | None:
        """Recover an unfinished handoff using original signed Temporal arguments."""
        existing = await self.lookup_execution(identity)
        if existing is not None:
            return existing
        try:
            with kafka_stage("temporal_lookup"):
                accepted = await self._launcher.lookup(identity)
            kafka_trigger_accepted(recovered=True, temporal_run_id=accepted.acceptance.temporal_run_id)
            return await self._confirm(accepted.preparation(), accepted.acceptance)
        except EventLaunchError as exc:
            return None if exc.code == SchedulingFailureCode.TEMPORAL_NOT_FOUND else self._failure(exc)
        except _STORAGE_ERRORS:
            return self._storage_failed()
        except (TypeError, ValueError):
            return BlockedDelivery(error_code=SchedulingFailureCode.EVIDENCE_MISMATCH)

    async def schedule(self, prepared: PreparedExecution) -> SchedulingResult:
        """Fence the source durably, then start and persist normal Execution evidence."""
        prepared = prepared.model_copy(deep=True)
        if self._resources is not None and not self._resources.scheduling_open:
            return BlockedDelivery(error_code=SchedulingFailureCode.STORAGE_UNAVAILABLE, start_rejected=True)
        try:
            with kafka_stage("admission") as measurement:
                handoff_id = await self._reserve(prepared)
                measurement["result"] = "success" if handoff_id is not None else "closed"
        except _STORAGE_ERRORS:
            return self._storage_failed()
        if handoff_id is None:
            return BlockedDelivery(error_code=SchedulingFailureCode.ADMISSION_CLOSED, start_rejected=True)
        return await self._start_reserved(prepared, handoff_id)

    async def _start_reserved(self, prepared: PreparedExecution, handoff_id: UUID) -> SchedulingResult:
        try:
            with kafka_stage("temporal_start"):
                acceptance = await self._launcher.start(prepared)
        except EventLaunchError as exc:
            if exc.start_rejected:
                return await self._reject_attempt(handoff_id, exc)
            return await self._recover_failed_start(prepared, exc)
        except (TypeError, ValueError):
            # An unclassified launcher error may follow acceptance. Only the
            # adapter can positively identify a rejected, unsubmitted start.
            return BlockedDelivery(error_code=SchedulingFailureCode.EVIDENCE_MISMATCH)
        kafka_trigger_accepted(temporal_run_id=acceptance.temporal_run_id)
        return await self._confirm(prepared, acceptance)

    async def _reject_attempt(self, handoff_id: UUID, failure: EventLaunchError) -> SchedulingResult:
        try:
            async with self._sessions() as session, session.begin():
                await session.exec(delete(EventSourceHandoff).where(col(EventSourceHandoff.id) == handoff_id))
        except _STORAGE_ERRORS:
            return self._storage_failed()
        return self._failure(failure)

    async def _reserve(self, prepared: PreparedExecution) -> UUID | None:
        """Commit evidence before starting Temporal, serialized with retirement."""
        async with self._sessions() as session, session.begin():
            lifecycle = await lock_source_lifecycle(session, prepared.identity.source_id)
            if lifecycle is None:
                return None
            subscription, source = lifecycle
            workflow = await session.get(Workflow, prepared.identity.workflow_id)
            if not lifecycle_admissible(
                subscription,
                source,
                workflow,
                workflow_id=prepared.identity.workflow_id,
                subscription_id=prepared.identity.subscription_id,
                source_id=prepared.identity.source_id,
                source_generation=prepared.identity.source_generation,
                configuration_revision=prepared.binding.configuration_revision,
                published_version_id=prepared.workflow_version_id,
            ):
                return None
            handoff = EventSourceHandoff(
                source_id=source.id,
                execution_id=prepared.execution_id,
                labels={"runtime_credential_id": str(prepared.binding.runtime_credential_id)},
            )
            session.add(handoff)
            await session.flush()
            return handoff.id

    @staticmethod
    async def _settle(session: AsyncSession, execution_id: UUID) -> None:
        await session.exec(delete(EventSourceHandoff).where(col(EventSourceHandoff.execution_id) == execution_id))

    async def _recover_failed_start(self, prepared: PreparedExecution, failure: EventLaunchError) -> SchedulingResult:
        if failure.start_rejected:
            return self._failure(failure)
        if failure.code not in {SchedulingFailureCode.TEMPORAL_UNAVAILABLE, SchedulingFailureCode.EVIDENCE_MISMATCH}:
            return self._failure(failure)
        try:
            with kafka_stage("temporal_lookup"):
                accepted = await self._launcher.lookup(prepared.identity)
        except EventLaunchError as exc:
            return self._failure(failure if exc.code == SchedulingFailureCode.TEMPORAL_NOT_FOUND else exc)
        kafka_trigger_accepted(recovered=True, temporal_run_id=accepted.acceptance.temporal_run_id)
        return await self._confirm(accepted.preparation(), accepted.acceptance)

    async def _persist(self, prepared: PreparedExecution, acceptance: TemporalAcceptance) -> ResolvedDelivery:
        with kafka_stage("execution_persistence"):
            return await self._persist_execution(prepared, acceptance)

    async def _persist_execution(self, prepared: PreparedExecution, acceptance: TemporalAcceptance) -> ResolvedDelivery:
        async with self._sessions() as session, session.begin():
            terminal = await EventExecutionStore(session).persist(prepared, acceptance)
            await self._settle(session, prepared.execution_id)
        return ResolvedDelivery(terminal=terminal)

    async def _confirm(self, prepared: PreparedExecution, acceptance: TemporalAcceptance) -> SchedulingResult:
        async with self._resources.finalization if self._resources is not None else nullcontext():
            try:
                return await self._persist(prepared, acceptance)
            except _STORAGE_ERRORS:
                # Retry identical accepted arguments after a lost commit response.
                if self._resources is not None:
                    self._resources.database_failed()
                try:
                    return await self._persist(prepared, acceptance)
                except _STORAGE_ERRORS:
                    return self._storage_failed()
                except (TypeError, ValueError):
                    return BlockedDelivery(error_code=SchedulingFailureCode.EVIDENCE_MISMATCH)
            except (TypeError, ValueError):
                return BlockedDelivery(error_code=SchedulingFailureCode.EVIDENCE_MISMATCH)
