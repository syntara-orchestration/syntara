"""Release unused sources without erasing resources for accepted workflows."""

from sqlalchemy import func
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.eventstreams.adapters.kafka_initial_position import KafkaPartitionInitialPosition
from syntara.eventstreams.exceptions import EventSubscriptionControlConflictError
from syntara.eventstreams.models.handoff import EventSourceHandoff
from syntara.eventstreams.models.source import EventSubscriptionSource
from syntara.eventstreams.models.subscription import EventSubscription
from syntara.workflows.models.execution import TERMINAL_EXECUTION_STATUSES, Execution


class EventRetirementService:
    """Reuse lifecycle locks and placement leases without per-worker stop rows."""

    def __init__(self, session: AsyncSession) -> None:
        """Use the caller's lifecycle transaction without committing independently."""
        self.session = session

    async def release_empty_source(self, source: EventSubscriptionSource) -> None:
        """Release fenced sources only when every tracked handoff has settled.

        Legacy initialized sources lack pre-start evidence and stay protected.
        Lease expiry alone never proves that Temporal has no accepted run.
        """
        subscription = await self.session.get(EventSubscription, source.subscription_id)
        now = (await self.session.exec(select(func.clock_timestamp()))).one()
        if source.retired_at is None or (
            subscription is not None
            and subscription.active_source_generation == source.generation
            and subscription.assigned_worker_id is not None
            and subscription.assignment_lease_until is not None
            and subscription.assignment_lease_until > now
        ):
            msg = "source_consumer_drain_pending"
            raise EventSubscriptionControlConflictError(msg)
        positions = (
            await self.session.exec(
                select(KafkaPartitionInitialPosition).where(col(KafkaPartitionInitialPosition.source_id) == source.id)
            )
        ).all()
        retained_execution = (
            await self.session.exec(
                select(Execution.id)
                .where(
                    col(Execution.execution_metadata)["event"]["identity"]["source_id"].as_string() == str(source.id)
                )
                .limit(1)
            )
        ).first()
        if not source.handoff_tracking and (
            source.initialized_at is not None or positions or retained_execution is not None
        ):
            msg = "source_handoff_safety_unproven"
            raise EventSubscriptionControlConflictError(msg)
        pending = (
            await self.session.exec(
                select(EventSourceHandoff.id).where(col(EventSourceHandoff.source_id) == source.id).limit(1)
            )
        ).first()
        active = (
            (
                await self.session.exec(
                    select(Execution.id)
                    .where(
                        col(Execution.execution_metadata)["event"]["identity"]["source_id"].as_string()
                        == str(source.id),
                        col(Execution.status).not_in(TERMINAL_EXECUTION_STATUSES),
                    )
                    .limit(1)
                )
            ).first()
            if subscription is not None
            else None
        )
        if pending is not None or active is not None:
            msg = "source_handoff_drain_pending"
            raise EventSubscriptionControlConflictError(msg)
        for position in positions:
            await self.session.delete(position)
        if positions:
            # Position rows deliberately RESTRICT deletion; release them only
            # after the consumer and handoff safety checks have passed.
            await self.session.flush()
        await self.session.delete(source)
