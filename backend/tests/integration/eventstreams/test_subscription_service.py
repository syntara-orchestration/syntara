"""DB-backed behavior of the event-subscription publication projection.

Exercises the EventSubscriptionService against an isolated per-test database:
publication create/update/retire, identity and group preservation, revision
changes, source replacement, unpublish, snapshots, conservative deletion guards,
and the absence of account-binding/standing-execution gates.
"""

from copy import deepcopy
from datetime import UTC, datetime
from typing import Any
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.audit.outbox.models import AuditOutboxRecord
from syntara.audit.seed import seed_audit_metadata
from syntara.authz.models import Project
from syntara.core.exceptions import SafeValueError
from syntara.core.models import User
from syntara.credentials.models.credential import Credential
from syntara.credentials.models.credential_type import CredentialType
from syntara.eventstreams.adapters.kafka_initial_position import KafkaPartitionInitialPosition
from syntara.eventstreams.audit.subscription_lifecycle import (
    EventSubscriptionStateChangedEvent,
    EventSubscriptionStateChangedHandler,
)
from syntara.eventstreams.exceptions import EventSubscriptionInUseError
from syntara.eventstreams.models.source import EventSubscriptionSource
from syntara.eventstreams.models.subscription import EventSubscription
from syntara.eventstreams.services.subscription_service import EventSubscriptionService
from syntara.integrations.models.integration import (
    Integration,
    IntegrationProjectAssignment,
    IntegrationScope,
    IntegrationType,
)
from syntara.integrations.models.integration_configuration import KafkaConfiguration, MCPServerConfiguration
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion

pytestmark = pytest.mark.integration


# ---------------------------------------------------------------------------
# Fixtures / helpers
# ---------------------------------------------------------------------------


@pytest_asyncio.fixture
async def kafka_integration(test_db_session: AsyncSession, test_user: User) -> Integration:
    integration = Integration(
        name=f"kafka-{uuid4().hex[:8]}",
        integration_type=IntegrationType.KAFKA,
        configuration=KafkaConfiguration(integration_type="kafka", bootstrap_servers=["broker:9092"]),
        enabled=True,
        created_by=test_user.id,
        updated_by=test_user.id,
    )
    test_db_session.add(integration)
    await test_db_session.flush()
    return integration


@pytest_asyncio.fixture
async def runtime_credential(test_db_session: AsyncSession, test_user: User, test_project_id: UUID) -> Credential:
    credential_type = CredentialType(
        name=f"kafka-conn-{uuid4().hex[:6]}",
        description="Kafka connection",
        inputs={"fields": [], "required": []},
        injectors={"extra_vars": {}, "env": {}, "file": {}},
        managed=True,
    )
    test_db_session.add(credential_type)
    await test_db_session.flush()
    credential = Credential(
        name=f"cred-{uuid4().hex[:6]}",
        credential_type_id=credential_type.id,
        project_id=test_project_id,
        created_by=test_user.id,
        enabled=True,
    )
    test_db_session.add(credential)
    await test_db_session.flush()
    return credential


@pytest_asyncio.fixture
async def workflow(test_db_session: AsyncSession, test_user: User, test_project_id: UUID) -> Workflow:
    wf = Workflow(
        name=f"wf-{uuid4().hex[:8]}",
        created_by=test_user.id,
        is_enabled=False,
        current_version=1,
        project_id=test_project_id,
    )
    test_db_session.add(wf)
    await test_db_session.flush()
    return wf


def _trigger_node(
    *,
    node_id: str,
    integration_id: UUID,
    credential_id: UUID,
    topic: str = "infra.alerts",
    input_schema: dict[str, Any] | None = None,
    start: dict[str, str] | None = None,
    group_id: str | None = None,
) -> dict[str, Any]:
    parameters: dict[str, Any] = {
        "topic": topic,
        "integration_id": str(integration_id),
        "credential_id": str(credential_id),
    }
    if input_schema is not None:
        parameters["input_schema"] = input_schema
    if start is not None:
        parameters["start"] = start
    if group_id is not None:
        parameters["group_id"] = group_id
    return {"id": node_id, "type": "event_subscribe_trigger", "parameters": parameters}


async def _make_version(
    session: AsyncSession,
    workflow: Workflow,
    test_user: User,
    triggers: list[dict[str, Any]],
    *,
    version: int,
) -> WorkflowVersion:
    wv = WorkflowVersion(
        workflow_id=workflow.id,
        version=version,
        schema_version="2.0.0",
        workflow_definition={
            "schema_version": "2.0.0",
            "name": workflow.name,
            "nodes": [],
            "edges": [],
            "triggers": triggers,
        },
        created_by=test_user.id,
    )
    session.add(wv)
    await session.flush()
    return wv


async def _subscriptions(session: AsyncSession, workflow_id: UUID) -> list[EventSubscription]:
    result = await session.exec(select(EventSubscription).where(col(EventSubscription.workflow_id) == workflow_id))
    return list(result.all())


async def _sources(session: AsyncSession, subscription_id: UUID) -> list[EventSubscriptionSource]:
    result = await session.exec(
        select(EventSubscriptionSource)
        .where(col(EventSubscriptionSource.subscription_id) == subscription_id)
        .order_by(col(EventSubscriptionSource.generation))
    )
    return list(result.all())


# ---------------------------------------------------------------------------
# Publication create / update / identity preservation
# ---------------------------------------------------------------------------


async def test_subscription_transitions_stage_audit_events_in_publication_transaction(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(AuditEventDispatcher, "_registry", {})
    AuditEventDispatcher.register({EventSubscriptionStateChangedEvent: EventSubscriptionStateChangedHandler()})
    await seed_audit_metadata(test_db_session)
    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )

    created = await service.sync_from_published_definition(workflow, version, enabled=True)
    await service.sync_from_published_definition(workflow, version, enabled=True)
    await service.sync_from_published_definition(workflow, enabled=False)
    await service.sync_from_published_definition(workflow, enabled=False)
    await service.sync_from_published_definition(workflow, version, enabled=True)
    empty_version = await _make_version(test_db_session, workflow, test_user, [], version=2)
    await service.sync_from_published_definition(workflow, empty_version, enabled=True)

    outbox = await test_db_session.exec(
        select(AuditOutboxRecord).where(
            col(AuditOutboxRecord.event_payload)["workflow_id"].as_string() == str(workflow.id),
            col(AuditOutboxRecord.event_payload)["source_component"].as_string() == "syntara.eventstreams.subscription",
        )
    )
    payloads = [record.event_payload for record in outbox.all()]
    assert sorted(payload["event_action"] for payload in payloads) == [
        "event_subscription_created",
        "event_subscription_disabled",
        "event_subscription_enabled",
        "event_subscription_retired",
    ]
    for payload in payloads:
        assert payload["actor_id"] == str(test_user.id)
        data = payload["structured_data"]
        assert data["subscription_id"] == str(created.created[0].subscription_id)
        assert {"topic", "configuration", "runtime_credential_id"}.isdisjoint(data)

    crud = await test_db_session.exec(
        select(AuditOutboxRecord).where(
            col(AuditOutboxRecord.event_payload)["event_action"].as_string() == "eventsubscription_create",
            col(AuditOutboxRecord.event_payload)["structured_data"]["resource_id"].as_string()
            == str(created.created[0].subscription_id),
        )
    )
    resource_data = crud.one().event_payload["structured_data"]["resource_data"]
    assert resource_data["workflow_id"] == str(workflow.id)
    assert {"filter", "input_schema", "runtime_credential_id"}.isdisjoint(resource_data)


async def test_publish_creates_subscription_and_source(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )

    changeset = await service.sync_from_published_definition(workflow, version, enabled=True)

    assert len(changeset.created) == 1
    subscriptions = await _subscriptions(test_db_session, workflow.id)
    assert len(subscriptions) == 1
    sub = subscriptions[0]
    assert sub.desired_enabled is True
    assert sub.retired is False
    assert sub.configuration_revision == 1
    assert sub.active_source_generation == 1
    assert sub.runtime_credential_id == runtime_credential.id
    assert sub.enabled_by == test_user.id

    sources = await _sources(test_db_session, sub.id)
    assert len(sources) == 1
    source = sources[0]
    assert source.generation == 1
    assert source.integration_id == kafka_integration.id
    assert source.integration_identity == kafka_integration.id
    assert source.transport == "kafka"
    assert source.configuration.group_id == f"syntara.{source.deployment_id}.{sub.id}.1"
    assert source.retired_at is None


@pytest.mark.parametrize("group_mode", ["omitted", "null", "same"])
async def test_consumption_settings_persist_and_republish_keeps_group(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
    group_mode: str,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    group_id = f"orders-{uuid4().hex}"
    first_node = _trigger_node(
        node_id="incoming",
        integration_id=kafka_integration.id,
        credential_id=runtime_credential.id,
        group_id=group_id,
        start={"position": "earliest", "added_partition_position": "latest", "offset_gap_policy": "fail"},
    )
    first_version = await _make_version(test_db_session, workflow, test_user, [first_node], version=1)
    first = (await service.sync_from_published_definition(workflow, first_version, enabled=True)).created[0]
    sources = await _sources(test_db_session, first.subscription_id)
    await test_db_session.refresh(sources[0])
    assert sources[0].configuration.start.model_dump(mode="json") == first_node["parameters"]["start"]
    assert sources[0].configuration.group_id == group_id
    assert sources[0].initialized_at is None

    second_node = _trigger_node(
        node_id="incoming",
        integration_id=kafka_integration.id,
        credential_id=runtime_credential.id,
        start={"offset_gap_policy": "latest"},
        group_id=group_id if group_mode == "same" else None,
    )
    if group_mode == "null":
        second_node["parameters"]["group_id"] = None
    second_version = await _make_version(test_db_session, workflow, test_user, [second_node], version=2)

    second = (await service.sync_from_published_definition(workflow, second_version, enabled=True)).updated[0]

    assert second.source_id == first.source_id
    assert second.source_generation == first.source_generation
    assert second.configuration.group_id == group_id
    assert second.configuration.start.model_dump(mode="json") == {
        "position": "latest",
        "added_partition_position": "earliest",
        "offset_gap_policy": "latest",
    }
    assert second.configuration_revision == first.configuration_revision + 1
    sources = await _sources(test_db_session, first.subscription_id)
    await test_db_session.refresh(sources[0])
    assert sources[0].configuration.start == second.configuration.start


async def test_group_is_locked_before_worker_activation(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    node = _trigger_node(
        node_id="incoming",
        integration_id=kafka_integration.id,
        credential_id=runtime_credential.id,
        group_id=f"orders-{uuid4().hex}",
    )
    first_version = await _make_version(test_db_session, workflow, test_user, [node], version=1)
    first = (await service.sync_from_published_definition(workflow, first_version, enabled=True)).created[0]
    node = deepcopy(node)
    node["parameters"]["group_id"] = f"changed-{uuid4().hex}"
    second_version = await _make_version(test_db_session, workflow, test_user, [node], version=2)

    with pytest.raises(SafeValueError, match="fixed after the first successful publication"):
        await service.sync_from_published_definition(workflow, second_version, enabled=True)

    sources = await _sources(test_db_session, first.subscription_id)
    assert len(sources) == 1
    assert sources[0].initialized_at is None
    assert sources[0].configuration.group_id == first.configuration.group_id


async def test_duplicate_custom_group_is_rejected_atomically(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    group_id = f"shared-{uuid4().hex}"
    nodes = [
        _trigger_node(
            node_id=node_id,
            integration_id=kafka_integration.id,
            credential_id=runtime_credential.id,
            group_id=group_id,
        )
        for node_id in ("first", "second")
    ]
    version = await _make_version(test_db_session, workflow, test_user, nodes, version=1)
    service = EventSubscriptionService(test_db_session, test_user)

    with pytest.raises(SafeValueError, match="already assigned to another source"):
        async with test_db_session.begin_nested():
            await service.sync_from_published_definition(workflow, version, enabled=True)

    assert await _subscriptions(test_db_session, workflow.id) == []


async def test_filter_republication_preserves_source_group_and_stored_position(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    configuration = {"expression": 'input.key.text.startsWith("orders-") && input.payload.value.ok'}
    node = _trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)
    node["parameters"]["filter"] = configuration
    first_version = await _make_version(test_db_session, workflow, test_user, [deepcopy(node)], version=1)
    created = await service.sync_from_published_definition(workflow, first_version, enabled=True)
    first = created.created[0]
    source_before = (await _sources(test_db_session, first.subscription_id))[0]
    group_before = source_before.configuration.group_id
    position = KafkaPartitionInitialPosition(
        source_id=source_before.id,
        partition=0,
        initialization_kind="first_activation",
        initial_next_offset=101,
        initial_commit_confirmed_at=datetime.now(UTC),
    )
    test_db_session.add(position)
    await test_db_session.flush()
    stored_position = position.model_dump()
    assert first.model_dump(mode="json")["filter"] == configuration

    changed = {"expression": 'input.key.text.startsWith("alerts-") && input.payload.value.ok'}
    node["parameters"]["filter"] = changed
    second_version = await _make_version(test_db_session, workflow, test_user, [deepcopy(node)], version=2)
    projected = await service.sync_from_published_definition(workflow, second_version, enabled=True)
    second = projected.updated[0]
    assert second.subscription_id == first.subscription_id
    assert second.source_id == first.source_id
    assert second.source_generation == first.source_generation
    assert second.configuration_revision == first.configuration_revision + 1
    assert second.model_dump(mode="json")["filter"] == changed
    assert second.prepared_filter is not None
    sources = await _sources(test_db_session, first.subscription_id)
    assert len(sources) == 1
    assert sources[0].configuration.group_id == group_before
    await test_db_session.refresh(position)
    assert position.model_dump() == stored_position

    third_version = await _make_version(test_db_session, workflow, test_user, [deepcopy(node)], version=3)
    unchanged = await service.sync_from_published_definition(workflow, third_version, enabled=True)
    assert unchanged.updated[0].configuration_revision == second.configuration_revision


@pytest.mark.parametrize(
    "configuration",
    [
        {"expression": "true", "format_version": 1},
        {"expression": "42"},
        {"expression": "input =="},
        {"expression": "unknown(input)"},
    ],
)
async def test_publication_rejects_invalid_direct_filter_configurations(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
    configuration: dict[str, Any],
) -> None:
    node = _trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)
    node["parameters"]["filter"] = configuration
    version = await _make_version(test_db_session, workflow, test_user, [node], version=1)
    with pytest.raises(SafeValueError, match="Invalid Event Subscribe"):
        await EventSubscriptionService(test_db_session, test_user).sync_from_published_definition(
            workflow, version, enabled=True
        )
    assert await _subscriptions(test_db_session, workflow.id) == []


@pytest.mark.parametrize("republish", [False, True])
async def test_second_trigger_failure_leaves_projection_unchanged(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
    *,
    republish: bool,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    first_trigger = _trigger_node(
        node_id="first", integration_id=kafka_integration.id, credential_id=runtime_credential.id
    )
    if republish:
        previous_version = await _make_version(test_db_session, workflow, test_user, [first_trigger], version=1)
        await service.sync_from_published_definition(workflow, previous_version, enabled=True)
        await service.sync_from_published_definition(workflow, enabled=False)

    subscriptions_before = [sub.model_dump() for sub in await _subscriptions(test_db_session, workflow.id)]
    sources_before = [
        source.model_dump() for source in (await test_db_session.exec(select(EventSubscriptionSource))).all()
    ]
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [
            _trigger_node(
                node_id="first",
                integration_id=kafka_integration.id,
                credential_id=runtime_credential.id,
                topic="changed.topic",
            ),
            _trigger_node(node_id="second", integration_id=uuid4(), credential_id=runtime_credential.id),
        ],
        version=2 if republish else 1,
    )

    with pytest.raises(SafeValueError, match="does not exist"):
        await service.sync_from_published_definition(workflow, version, enabled=True)

    # Check the open transaction: an explicit rollback would hide a partial projection.
    assert [sub.model_dump() for sub in await _subscriptions(test_db_session, workflow.id)] == subscriptions_before
    assert [
        source.model_dump() for source in (await test_db_session.exec(select(EventSubscriptionSource))).all()
    ] == sources_before


async def test_republish_same_source_preserves_identity_without_new_generation(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    node = _trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)
    v1 = await _make_version(test_db_session, workflow, test_user, [node], version=1)
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    sub_before = (await _subscriptions(test_db_session, workflow.id))[0]
    source_before = (await _sources(test_db_session, sub_before.id))[0]
    subscription_id = sub_before.id
    revision_before = sub_before.configuration_revision

    v2 = await _make_version(test_db_session, workflow, test_user, [node], version=2)
    changeset = await service.sync_from_published_definition(workflow, v2, enabled=True)

    assert len(changeset.updated) == 1
    assert len(changeset.created) == 0
    subscriptions = await _subscriptions(test_db_session, workflow.id)
    assert len(subscriptions) == 1
    sub_after = subscriptions[0]
    assert sub_after.id == subscription_id
    assert sub_after.published_version_id == v2.id  # pointer advances
    assert sub_after.configuration_revision == revision_before  # no config change
    assert sub_after.active_source_generation == 1

    sources = await _sources(test_db_session, sub_after.id)
    assert len(sources) == 1  # no new generation for unchanged source identity
    assert sources[0].id == source_before.id
    assert sources[0].configuration.group_id == source_before.configuration.group_id


async def test_configuration_change_advances_revision_same_source(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    v1 = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    sub_before = (await _subscriptions(test_db_session, workflow.id))[0]
    subscription_id = sub_before.id
    revision_before = sub_before.configuration_revision

    v2 = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [
            _trigger_node(
                node_id="incoming",
                integration_id=kafka_integration.id,
                credential_id=runtime_credential.id,
                input_schema={"type": "object", "required": ["severity"]},
            )
        ],
        version=2,
    )
    await service.sync_from_published_definition(workflow, v2, enabled=True)

    sub_after = (await _subscriptions(test_db_session, workflow.id))[0]
    assert sub_after.id == subscription_id
    assert sub_after.configuration_revision == revision_before + 1
    assert sub_after.input_schema == {"type": "object", "required": ["severity"]}
    # Same source generation/group preserved through a non-source config change.
    assert sub_after.active_source_generation == 1
    assert len(await _sources(test_db_session, sub_after.id)) == 1


async def test_source_replacement_retires_old_and_allocates_new_generation(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    v1 = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [
            _trigger_node(
                node_id="incoming",
                integration_id=kafka_integration.id,
                credential_id=runtime_credential.id,
                topic="topic-a",
            )
        ],
        version=1,
    )
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    sub = (await _subscriptions(test_db_session, workflow.id))[0]
    subscription_id = sub.id
    revision_before = sub.configuration_revision
    gen1 = (await _sources(test_db_session, sub.id))[0]

    v2 = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [
            _trigger_node(
                node_id="incoming",
                integration_id=kafka_integration.id,
                credential_id=runtime_credential.id,
                topic="topic-b",
            )
        ],
        version=2,
    )
    await service.sync_from_published_definition(workflow, v2, enabled=True)

    sub_after = (await _subscriptions(test_db_session, workflow.id))[0]
    assert sub_after.id == subscription_id  # subscription identity preserved
    assert sub_after.active_source_generation == 2
    assert sub_after.configuration_revision == revision_before + 1

    sources = await _sources(test_db_session, sub.id)
    assert len(sources) == 2  # old evidence retained, not deleted
    old, new = sources[0], sources[1]
    assert old.id == gen1.id
    assert old.retired_at is not None  # prior source retired
    assert new.generation == 2
    assert new.configuration.topic == "topic-b"
    assert new.configuration.group_id != old.configuration.group_id  # fresh group


# ---------------------------------------------------------------------------
# Unpublish / re-enable / retirement
# ---------------------------------------------------------------------------


async def test_unpublish_disables_and_retains_identity(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    v1 = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    sub_before = (await _subscriptions(test_db_session, workflow.id))[0]
    subscription_id = sub_before.id
    revision_before = sub_before.configuration_revision
    source_before = (await _sources(test_db_session, sub_before.id))[0]

    changeset = await service.sync_from_published_definition(workflow, v1, enabled=False)

    assert changeset.disabled == [subscription_id]
    sub_after = (await _subscriptions(test_db_session, workflow.id))[0]
    assert sub_after.id == subscription_id
    assert sub_after.desired_enabled is False
    assert sub_after.retired is False
    assert sub_after.configuration_revision == revision_before + 1
    # Source + group + progress retained for republish (recoverable row preserved).
    sources = await _sources(test_db_session, sub_after.id)
    assert len(sources) == 1
    assert sources[0].id == source_before.id
    assert sources[0].retired_at is None


async def test_unpublish_with_missing_version_still_disables(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    # Mirrors unpublish when the published-version record is absent: the disable
    # path is keyed by workflow and must run with version=None.
    service = EventSubscriptionService(test_db_session, test_user)
    v1 = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    sub_before = (await _subscriptions(test_db_session, workflow.id))[0]
    source_before = (await _sources(test_db_session, sub_before.id))[0]

    changeset = await service.sync_from_published_definition(workflow, None, enabled=False)

    assert changeset.disabled == [sub_before.id]
    sub_after = (await _subscriptions(test_db_session, workflow.id))[0]
    assert sub_after.desired_enabled is False
    assert sub_after.retired is False
    # Identity/group/progress retained even without the version record.
    sources = await _sources(test_db_session, sub_after.id)
    assert len(sources) == 1
    assert sources[0].id == source_before.id
    assert sources[0].retired_at is None


async def test_republish_after_unpublish_reenables_same_identity(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    node = _trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)
    v1 = await _make_version(test_db_session, workflow, test_user, [node], version=1)
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    source_before = (await _sources(test_db_session, (await _subscriptions(test_db_session, workflow.id))[0].id))[0]
    await service.sync_from_published_definition(workflow, v1, enabled=False)

    v2 = await _make_version(test_db_session, workflow, test_user, [node], version=2)
    await service.sync_from_published_definition(workflow, v2, enabled=True)

    sub = (await _subscriptions(test_db_session, workflow.id))[0]
    assert sub.desired_enabled is True
    sources = await _sources(test_db_session, sub.id)
    assert len(sources) == 1  # no new generation; backlog/progress retained
    assert sources[0].id == source_before.id
    assert sources[0].configuration.group_id == source_before.configuration.group_id


@pytest.mark.parametrize("desired_enabled", [False, True])
async def test_republish_clears_legacy_pause_and_preserves_source(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
    *,
    desired_enabled: bool,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    node = _trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)
    v1 = await _make_version(test_db_session, workflow, test_user, [node], version=1)
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    subscription = (await _subscriptions(test_db_session, workflow.id))[0]
    source = (await _sources(test_db_session, subscription.id))[0]
    subscription_id, source_id, group_id = subscription.id, source.id, source.configuration.group_id
    revision = subscription.configuration_revision
    subscription.paused = True
    subscription.desired_enabled = desired_enabled
    await test_db_session.flush()

    v2 = await _make_version(test_db_session, workflow, test_user, [node], version=2)
    changeset = await service.sync_from_published_definition(workflow, v2, enabled=True)

    saved = (await _subscriptions(test_db_session, workflow.id))[0]
    assert saved.id == subscription_id
    assert saved.published_version_id == v2.id
    assert not saved.paused
    assert saved.desired_enabled
    assert saved.configuration_revision == revision + 1
    assert not changeset.updated[0].paused
    sources = await _sources(test_db_session, saved.id)
    assert len(sources) == 1
    assert sources[0].id == source_id
    assert sources[0].configuration.group_id == group_id


async def test_trigger_removal_retires_subscription_and_preserves_rows(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    v1 = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    sub = (await _subscriptions(test_db_session, workflow.id))[0]

    v2 = await _make_version(test_db_session, workflow, test_user, [], version=2)
    changeset = await service.sync_from_published_definition(workflow, v2, enabled=True)

    assert changeset.retired == [sub.id]
    sub_after = (await _subscriptions(test_db_session, workflow.id))[0]
    assert sub_after.retired is True
    assert sub_after.desired_enabled is False
    # Evidence preserved: subscription + source rows remain, source retired not deleted.
    sources = await _sources(test_db_session, sub.id)
    assert len(sources) == 1
    assert sources[0].retired_at is not None


async def test_retired_subscription_coexists_with_new_subscription_for_same_trigger(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    node = _trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)
    v1 = await _make_version(test_db_session, workflow, test_user, [node], version=1)
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    v2 = await _make_version(test_db_session, workflow, test_user, [], version=2)
    await service.sync_from_published_definition(workflow, v2, enabled=True)  # retires it

    v3 = await _make_version(test_db_session, workflow, test_user, [node], version=3)
    await service.sync_from_published_definition(workflow, v3, enabled=True)  # recreates

    subscriptions = await _subscriptions(test_db_session, workflow.id)
    assert len(subscriptions) == 2  # one retired + one live
    live = [s for s in subscriptions if not s.retired]
    retired = [s for s in subscriptions if s.retired]
    assert len(live) == 1
    assert len(retired) == 1
    assert live[0].id != retired[0].id


# ---------------------------------------------------------------------------
# Multiple triggers / snapshots / validation
# ---------------------------------------------------------------------------


async def test_two_triggers_create_distinct_subscriptions_and_groups(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [
            _trigger_node(
                node_id="a", integration_id=kafka_integration.id, credential_id=runtime_credential.id, topic="t-a"
            ),
            _trigger_node(
                node_id="b", integration_id=kafka_integration.id, credential_id=runtime_credential.id, topic="t-b"
            ),
        ],
        version=1,
    )
    changeset = await service.sync_from_published_definition(workflow, version, enabled=True)

    assert len(changeset.created) == 2
    subscriptions = await _subscriptions(test_db_session, workflow.id)
    assert len(subscriptions) == 2
    group_ids = set()
    for sub in subscriptions:
        source = (await _sources(test_db_session, sub.id))[0]
        group_ids.add(source.configuration.group_id)
    assert len(group_ids) == 2  # distinct groups even for same integration


async def test_build_snapshot_after_unpublish_remains_discoverable(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    v1 = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    await service.sync_from_published_definition(workflow, v1, enabled=False)

    sub = (await _subscriptions(test_db_session, workflow.id))[0]
    snapshot = await service.build_snapshot(sub)

    assert snapshot is not None
    assert snapshot.subscription_id == sub.id
    assert snapshot.desired_enabled is False  # discoverable for downstream recovery
    assert snapshot.configuration.group_id.endswith(f".{sub.id}.1")


async def test_sync_rejects_missing_integration(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=uuid4(), credential_id=runtime_credential.id)],
        version=1,
    )

    with pytest.raises(SafeValueError):
        await service.sync_from_published_definition(workflow, version, enabled=True)


# ---------------------------------------------------------------------------
# Activation-time resource/scope checks (AC5) — applied on every enabling publish
# ---------------------------------------------------------------------------


async def test_sync_rejects_cross_project_credential(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
) -> None:
    other_project = Project(name=f"other-{uuid4().hex[:8]}", description="other")
    test_db_session.add(other_project)
    await test_db_session.flush()
    credential_type = CredentialType(
        name=f"kc-{uuid4().hex[:6]}",
        description="Kafka connection",
        inputs={"fields": [], "required": []},
        injectors={"extra_vars": {}, "env": {}, "file": {}},
        managed=True,
    )
    test_db_session.add(credential_type)
    await test_db_session.flush()
    foreign_credential = Credential(
        name=f"cred-{uuid4().hex[:6]}",
        credential_type_id=credential_type.id,
        project_id=other_project.id,
        created_by=test_user.id,
        enabled=True,
    )
    test_db_session.add(foreign_credential)
    await test_db_session.flush()

    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=foreign_credential.id)],
        version=1,
    )

    with pytest.raises(SafeValueError, match="different project"):
        await service.sync_from_published_definition(workflow, version, enabled=True)
    assert await _subscriptions(test_db_session, workflow.id) == []


async def test_sync_rejects_project_integration_not_assigned_to_workflow_project(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    kafka_integration.scope = IntegrationScope.PROJECT
    await test_db_session.flush()

    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )

    with pytest.raises(SafeValueError, match="not accessible in this project"):
        await service.sync_from_published_definition(workflow, version, enabled=True)
    assert await _subscriptions(test_db_session, workflow.id) == []


async def test_republish_rejects_project_integration_after_assignment_removed(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    kafka_integration.scope = IntegrationScope.PROJECT
    assignment = IntegrationProjectAssignment(integration_id=kafka_integration.id, project_id=workflow.project_id)
    test_db_session.add(assignment)
    await test_db_session.flush()

    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )
    await service.sync_from_published_definition(workflow, version, enabled=True)
    await service.sync_from_published_definition(workflow, enabled=False)
    await test_db_session.delete(assignment)
    await test_db_session.flush()

    with pytest.raises(SafeValueError, match="not accessible in this project"):
        await service.sync_from_published_definition(workflow, version, enabled=True)

    subscriptions = await _subscriptions(test_db_session, workflow.id)
    assert len(subscriptions) == 1
    assert subscriptions[0].desired_enabled is False


async def test_sync_rejects_disabled_integration(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    runtime_credential: Credential,
) -> None:
    disabled_integration = Integration(
        name=f"kafka-{uuid4().hex[:8]}",
        integration_type=IntegrationType.KAFKA,
        configuration=KafkaConfiguration(integration_type="kafka", bootstrap_servers=["broker:9092"]),
        enabled=False,
        created_by=test_user.id,
        updated_by=test_user.id,
    )
    test_db_session.add(disabled_integration)
    await test_db_session.flush()

    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [
            _trigger_node(
                node_id="incoming", integration_id=disabled_integration.id, credential_id=runtime_credential.id
            )
        ],
        version=1,
    )

    with pytest.raises(SafeValueError, match="disabled"):
        await service.sync_from_published_definition(workflow, version, enabled=True)


async def test_sync_rejects_disabled_credential(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    test_project_id: UUID,
) -> None:
    credential_type = CredentialType(
        name=f"kc-{uuid4().hex[:6]}",
        description="Kafka connection",
        inputs={"fields": [], "required": []},
        injectors={"extra_vars": {}, "env": {}, "file": {}},
        managed=True,
    )
    test_db_session.add(credential_type)
    await test_db_session.flush()
    disabled_credential = Credential(
        name=f"cred-{uuid4().hex[:6]}",
        credential_type_id=credential_type.id,
        project_id=test_project_id,
        created_by=test_user.id,
        enabled=False,
    )
    test_db_session.add(disabled_credential)
    await test_db_session.flush()

    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=disabled_credential.id)],
        version=1,
    )

    with pytest.raises(SafeValueError, match="disabled"):
        await service.sync_from_published_definition(workflow, version, enabled=True)


async def test_sync_rejects_transport_integration_mismatch(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    runtime_credential: Credential,
) -> None:
    # A kafka-transport trigger pointing at a non-Kafka Integration must surface a
    # clean SafeValueError, not an opaque bare ValueError.
    mcp_integration = Integration(
        name=f"mcp-{uuid4().hex[:8]}",
        integration_type=IntegrationType.MCP_SERVER,
        configuration=MCPServerConfiguration(integration_type="mcp_server", base_url="https://example.com"),
        enabled=True,
        created_by=test_user.id,
        updated_by=test_user.id,
    )
    test_db_session.add(mcp_integration)
    await test_db_session.flush()

    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=mcp_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )

    with pytest.raises(SafeValueError, match="transport does not match"):
        await service.sync_from_published_definition(workflow, version, enabled=True)


# ---------------------------------------------------------------------------
# Conservative deletion guards (AC5)
# ---------------------------------------------------------------------------


async def test_deletion_guards_block_while_bound(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )
    await service.sync_from_published_definition(workflow, version, enabled=True)

    with pytest.raises(EventSubscriptionInUseError):
        await service.assert_workflow_not_bound(workflow.id, workflow.name)
    with pytest.raises(EventSubscriptionInUseError):
        await service.assert_integration_not_bound(kafka_integration.id, kafka_integration.name)
    with pytest.raises(EventSubscriptionInUseError):
        await service.assert_credential_not_bound(runtime_credential.id, runtime_credential.name)


async def test_deletion_guards_pass_when_unbound(
    test_db_session: AsyncSession,
    test_user: User,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    # No subscriptions exist; guards must not raise.
    await service.assert_workflow_not_bound(uuid4(), "unused-workflow")
    await service.assert_integration_not_bound(uuid4(), "unused-integration")
    await service.assert_credential_not_bound(uuid4(), "unused-credential")


@pytest.mark.parametrize("enabled", [False, True])
async def test_retired_empty_subscription_deletion_requires_disabled_workflow(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
    *,
    enabled: bool,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    v1 = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )
    await service.sync_from_published_definition(workflow, v1, enabled=True)
    v2 = await _make_version(test_db_session, workflow, test_user, [], version=2)
    await service.sync_from_published_definition(workflow, v2, enabled=True)  # retires subscription
    workflow.published_version_id = v2.id if enabled else None
    workflow.is_enabled = enabled
    await test_db_session.flush()

    if enabled:
        # Retirement does not authorize deletion while publication remains enabled.
        with pytest.raises(EventSubscriptionInUseError):
            await service.assert_workflow_not_bound(workflow.id, workflow.name)
    else:
        # No consumers, deliveries or recovery evidence remain to protect.
        await service.assert_workflow_not_bound(workflow.id, workflow.name)
        assert not (
            await test_db_session.exec(select(EventSubscription).where(EventSubscription.workflow_id == workflow.id))
        ).all()
        assert not (await test_db_session.exec(select(EventSubscriptionSource))).all()


async def test_workflow_delete_restrict_fk_blocks_at_database(
    test_db_session: AsyncSession,
    test_user: User,
    workflow: Workflow,
    kafka_integration: Integration,
    runtime_credential: Credential,
) -> None:
    service = EventSubscriptionService(test_db_session, test_user)
    version = await _make_version(
        test_db_session,
        workflow,
        test_user,
        [_trigger_node(node_id="incoming", integration_id=kafka_integration.id, credential_id=runtime_credential.id)],
        version=1,
    )
    await service.sync_from_published_definition(workflow, version, enabled=True)

    # The RESTRICT FK is the DB backstop even if the app-level guard is bypassed.
    await test_db_session.delete(workflow)
    with pytest.raises(IntegrityError):
        await test_db_session.flush()
