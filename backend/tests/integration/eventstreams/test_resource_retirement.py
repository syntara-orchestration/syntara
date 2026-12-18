"""Resource deletion must preserve project boundaries, recovery evidence, and API errors."""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from sqlmodel import col, select

from syntara.authz.models.project import Project
from syntara.core.models import User
from syntara.credentials.models.credential import Credential
from syntara.eventstreams.exceptions import EventSubscriptionInUseError
from syntara.eventstreams.models.handoff import EventSourceHandoff
from syntara.eventstreams.models.source import EventSubscriptionSource
from syntara.eventstreams.models.subscription import EventSubscription
from syntara.eventstreams.services.subscription_service import EventSubscriptionService, lock_source_lifecycle
from syntara.integrations.models.integration import Integration, IntegrationScope
from syntara.projects.service import ProjectService
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.services.workflow_service import WorkflowService

pytestmark = pytest.mark.integration


async def retire(context, *, disable_workflow: bool = False):
    async with context.session_factory() as session, session.begin():
        lifecycle = await lock_source_lifecycle(session, context.snapshot.source_id)
        assert lifecycle is not None
        subscription, source = lifecycle
        subscription.retired = True
        subscription.desired_enabled = False
        source.retired_at = datetime.now(UTC)
        if disable_workflow:
            workflow = await session.get(Workflow, context.snapshot.workflow_id)
            workflow.is_enabled = False
            workflow.published_version_id = None


@pytest.mark.usefixtures("ep_deletion_acknowledged")
@pytest.mark.parametrize("retired", [False, True])
async def test_project_delete_requires_subscription_retirement(delivery_context, *, retired):
    context = delivery_context
    project_id = uuid4()
    snapshot = context.snapshot
    async with context.session_factory() as session, session.begin():
        session.add(Project(id=project_id, name=f"event-project-{project_id}"))
        await session.flush()
        workflow = await session.get(Workflow, snapshot.workflow_id)
        subscription = await session.get(EventSubscription, snapshot.subscription_id)
        credential = await session.get(Credential, snapshot.runtime_credential_id)
        workflow.project_id = subscription.project_id = credential.project_id = project_id

    if retired:
        await retire(context, disable_workflow=True)

    async with context.session_factory() as session:
        workflow = await session.get(Workflow, snapshot.workflow_id)
        actor = await session.get(User, workflow.created_by)
        service = ProjectService(session, actor)
        if retired:
            await service.delete_project(project_id)
            assert await session.get(Project, project_id) is None
            assert await session.get(EventSubscription, snapshot.subscription_id) is None
        else:
            with pytest.raises(EventSubscriptionInUseError):
                await service.delete_project(project_id)
            assert await session.get(Project, project_id) is not None


async def test_shared_integration_cleanup_preserves_other_projects_subscription(delivery_context):
    context = delivery_context
    other_project = Project(name="other-retirement-project")
    async with context.session_factory() as session, session.begin():
        session.add(other_project)
        await session.flush()
        subscription = await session.get(EventSubscription, context.snapshot.subscription_id)
        workflow = await session.get(Workflow, context.snapshot.workflow_id)
        credential = await session.get(Credential, context.snapshot.runtime_credential_id)
        integration = await session.get(Integration, context.snapshot.integration_id)
        assert integration.scope == IntegrationScope.GLOBAL
        subscription.project_id = workflow.project_id = credential.project_id = other_project.id
    await retire(context)
    async with context.session_factory() as session, session.begin():
        workflow = await session.get(Workflow, context.snapshot.workflow_id)
        actor = await session.get(User, workflow.created_by)
        await EventSubscriptionService(session, actor).assert_integration_not_bound(
            context.snapshot.integration_id, "shared"
        )
        assert await session.get(EventSubscriptionSource, context.snapshot.source_id) is None
        assert await session.get(EventSubscription, context.snapshot.subscription_id) is not None


async def test_credential_cleanup_does_not_delete_another_projects_retired_subscription(delivery_context):
    context = delivery_context
    other_project = Project(name="other-credential-project")
    async with context.session_factory() as session, session.begin():
        session.add(other_project)
        await session.flush()
        subscription = await session.get(EventSubscription, context.snapshot.subscription_id)
        # Emulate an older inconsistent binding: the FK permits it, but cleanup
        # must not turn credential deletion into cross-project subscription deletion.
        subscription.project_id = other_project.id
    await retire(context)
    async with context.session_factory() as session, session.begin():
        workflow = await session.get(Workflow, context.snapshot.workflow_id)
        actor = await session.get(User, workflow.created_by)
        with pytest.raises(EventSubscriptionInUseError):
            await EventSubscriptionService(session, actor).assert_credential_not_bound(
                context.snapshot.runtime_credential_id, "runtime"
            )
        assert await session.get(EventSubscription, context.snapshot.subscription_id) is not None
        assert await session.get(EventSubscriptionSource, context.snapshot.source_id) is not None


async def test_credential_cleanup_can_release_a_retired_subscription_after_integration_cleanup(delivery_context):
    context = delivery_context
    await retire(context)
    async with context.session_factory() as session, session.begin():
        workflow = await session.get(Workflow, context.snapshot.workflow_id)
        actor = await session.get(User, workflow.created_by)
        service = EventSubscriptionService(session, actor)
        await service.assert_integration_not_bound(context.snapshot.integration_id, "shared")
        assert await session.get(EventSubscription, context.snapshot.subscription_id) is not None
        await service.assert_credential_not_bound(context.snapshot.runtime_credential_id, "runtime")
        assert await session.get(EventSubscription, context.snapshot.subscription_id) is None


@pytest.mark.parametrize("resource", ["integrations", "credentials", "workflows"])
@pytest.mark.parametrize("reason", ["handoff", "consumer", "legacy"])
async def test_delete_endpoint_preserves_in_use_problem_code(auth_client, delivery_context, resource, reason):
    context = delivery_context
    await retire(context, disable_workflow=resource == "workflows")
    async with context.session_factory() as session, session.begin():
        source = await session.get(EventSubscriptionSource, context.snapshot.source_id)
        subscription = await session.get(EventSubscription, context.snapshot.subscription_id)
        if reason == "handoff":
            session.add(
                EventSourceHandoff(
                    source_id=source.id,
                    execution_id=uuid4(),
                    labels={"runtime_credential_id": str(context.snapshot.runtime_credential_id)},
                )
            )
        elif reason == "consumer":
            subscription.assigned_worker_id = uuid4()
            subscription.assignment_lease_until = datetime.now(UTC) + timedelta(minutes=1)
        else:
            source.handoff_tracking = False
            source.initialized_at = datetime.now(UTC)
    resource_id = {
        "integrations": context.snapshot.integration_id,
        "credentials": context.snapshot.runtime_credential_id,
        "workflows": context.snapshot.workflow_id,
    }[resource]
    response = await auth_client.delete(f"/api/v1/{resource}/{resource_id}")
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "EVENT_SUBSCRIPTION_IN_USE"
    assert "still bound" in response.json()["detail"]
    async with context.session_factory() as session:
        assert await session.get(Workflow, context.snapshot.workflow_id) is not None
        assert await session.get(EventSubscription, context.snapshot.subscription_id) is not None
        assert await session.get(EventSubscriptionSource, context.snapshot.source_id) is not None
        if reason == "handoff":
            assert (await session.exec(select(EventSourceHandoff))).one().source_id == context.snapshot.source_id


async def test_historical_credential_label_blocks_delete_without_current_binding(delivery_context):
    context = delivery_context
    credential_id = context.snapshot.runtime_credential_id
    async with context.session_factory() as session, session.begin():
        current = await session.get(Credential, credential_id)
        replacement = Credential(
            name="replacement-runtime",
            project_id=current.project_id,
            credential_type_id=current.credential_type_id,
            created_by=current.created_by,
        )
        session.add(replacement)
        await session.flush()
        subscription = await session.get(EventSubscription, context.snapshot.subscription_id)
        subscription.runtime_credential_id = replacement.id
        session.add(
            EventSourceHandoff(
                source_id=context.snapshot.source_id,
                execution_id=uuid4(),
                labels={"runtime_credential_id": str(credential_id)},
            )
        )
    async with context.session_factory() as session, session.begin():
        workflow = await session.get(Workflow, context.snapshot.workflow_id)
        actor = await session.get(User, workflow.created_by)
        service = EventSubscriptionService(session, actor)
        assert await service._count_subscriptions(col(EventSubscription.runtime_credential_id) == credential_id) == 0
        with pytest.raises(EventSubscriptionInUseError) as raised:
            await service.assert_credential_not_bound(credential_id, "historical")
        assert raised.value.total_count == 1


async def test_retired_credential_subscription_delete_has_transactional_crud_audit(delivery_context):
    from syntara.audit.context_managers import actor_context
    from syntara.audit.outbox.models import AuditEventSource, AuditOutboxRecord, AuditTableMetadata

    context = delivery_context
    await retire(context)
    async with context.session_factory() as session:
        # The integration database template truncates metadata; production
        # seed_audit_metadata installs this entry from EventSubscription's model.
        session.add(
            AuditTableMetadata(table_name="event_subscriptions", model_name="EventSubscription", audit_level="full")
        )
        await session.commit()
        workflow = await session.get(Workflow, context.snapshot.workflow_id)
        actor = await session.get(User, workflow.created_by)
        with actor_context(actor=actor):
            await EventSubscriptionService(session, actor).assert_credential_not_bound(
                context.snapshot.runtime_credential_id, "runtime"
            )
            await session.commit()
        records = (
            await session.exec(
                select(AuditOutboxRecord).where(
                    AuditOutboxRecord.event_source == AuditEventSource.CRUD_EVENT,
                    col(AuditOutboxRecord.event_payload)["event_action"].as_string() == "eventsubscription_delete",
                    col(AuditOutboxRecord.event_payload)["structured_data"]["resource_id"].as_string()
                    == str(context.snapshot.subscription_id),
                )
            )
        ).all()
        assert len(records) == 1
        assert records[0].event_payload["actor_id"] == str(actor.id)


async def test_drained_workflow_delete_endpoint_releases_tracked_source(auth_client, delivery_context, monkeypatch):
    context = delivery_context
    await retire(context, disable_workflow=True)
    # Scheduled-trigger cleanup is separate from event source retirement.
    cleanup = Mock()
    monkeypatch.setattr(WorkflowService, "_schedule_trigger_deletion", cleanup)
    # Execution Plane cleanup is a live HTTP dependency; this test covers AO-side
    # retirement, so acknowledge the deletion intent without reaching EP.
    scheduled = AsyncMock()
    monkeypatch.setattr("syntara.workflows.services.workflow_service.delete_execution_plane_work_items", scheduled)
    response = await auth_client.delete(f"/api/v1/workflows/{context.snapshot.workflow_id}")
    assert response.status_code == 204, response.text
    scheduled.assert_awaited_once_with(owner_field="workflow_id", owner_id=context.snapshot.workflow_id)
    async with context.session_factory() as session:
        assert await session.get(Workflow, context.snapshot.workflow_id) is None
        assert await session.get(EventSubscription, context.snapshot.subscription_id) is None
        assert await session.get(EventSubscriptionSource, context.snapshot.source_id) is None
        assert await session.get(Integration, context.snapshot.integration_id) is not None
        assert await session.get(Credential, context.snapshot.runtime_credential_id) is not None
    cleanup.assert_called_once_with(context.snapshot.workflow_id)
