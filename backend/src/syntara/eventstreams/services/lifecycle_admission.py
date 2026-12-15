"""Shared publication and source checks at both admission transaction boundaries."""

from uuid import UUID

from syntara.eventstreams.models.source import EventSubscriptionSource
from syntara.eventstreams.models.subscription import EventSubscription
from syntara.workflows.models.workflow import Workflow


def lifecycle_admissible(
    subscription: EventSubscription,
    source: EventSubscriptionSource,
    workflow: Workflow | None,
    *,
    workflow_id: UUID,
    subscription_id: UUID,
    source_id: UUID,
    source_generation: int,
    configuration_revision: int,
    published_version_id: UUID,
) -> bool:
    """Require the exact active binding; callers retain lifecycle locks and resolve credentials."""
    return (
        workflow is not None
        and workflow.id == workflow_id == subscription.workflow_id
        and subscription.id == subscription_id == source.subscription_id
        and source.id == source_id
        and subscription.active_source_generation == source.generation == source_generation
        and subscription.configuration_revision == configuration_revision
        and subscription.published_version_id == workflow.published_version_id == published_version_id
        and source.retired_at is None
        and not subscription.retired
        and not subscription.paused
        and subscription.desired_enabled
        and workflow.is_enabled
    )
