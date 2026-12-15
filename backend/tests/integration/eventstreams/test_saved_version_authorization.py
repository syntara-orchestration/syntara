"""Saved activation authorizes changed Kafka bindings without repeating selection checks."""

from copy import deepcopy
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.core.models import User
from syntara.eventstreams.models.subscription import EventSubscription
from syntara.workflows.models.validation_finding import ValidationResult
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion
from syntara.workflows.services.workflow_service import WorkflowService

pytestmark = pytest.mark.integration


async def _save_version(
    session: AsyncSession,
    workflow: Workflow,
    actor: User,
    definition: dict[str, Any],
    *,
    version: int,
    topic: str,
) -> None:
    """Persist a valid frozen draft without adding a publication event."""
    updated = deepcopy(definition)
    updated["triggers"][0]["parameters"]["topic"] = topic
    session.add(
        WorkflowVersion(
            workflow_id=workflow.id,
            version=version,
            schema_version="2.0.0",
            workflow_definition=updated,
            created_by=actor.id,
        )
    )
    workflow.current_version = version
    await session.commit()


@pytest.mark.parametrize(("target", "allowed"), [("published", False), ("draft", True), ("draft", False)])
async def test_saved_activation_uses_latest_published_binding_without_integration_visibility(
    delivery_context, monkeypatch, target, allowed
):
    context = delivery_context
    monkeypatch.setattr(
        "syntara.workflows.services.workflow_service.get_system_continue_on_failure", AsyncMock(return_value=False)
    )
    async with context.session_factory() as session:
        workflow = await session.get(Workflow, context.snapshot.workflow_id)
        actor = await session.get(User, workflow.created_by)
        first = await session.get(WorkflowVersion, context.snapshot.published_version_id)
        definition = deepcopy(first.workflow_definition)
        definition["nodes"] = [
            {
                "id": "after",
                "name": "After",
                "type": "script",
                "parameters": {"language": "python", "code": "print('hello')"},
            }
        ]
        first.workflow_definition = definition
        await session.commit()
        service = WorkflowService(session, actor, opa_client=MagicMock())
        # This test targets credential binding authorization; step-type write
        # verdicts are covered by the node permission suites.
        monkeypatch.setattr(service, "_check_node_kind_write_permission", AsyncMock())
        visibility = AsyncMock(return_value=[context.snapshot.integration_id])
        monkeypatch.setattr(service, "_resolve_visible_integration_ids", visibility)
        # Scheduling/webhook I/O is unrelated to activation authorization.
        monkeypatch.setattr(service, "_sync_all_trigger_types", AsyncMock())
        monkeypatch.setattr(service, "_sync_scheduled_triggers", AsyncMock())
        monkeypatch.setattr(service, "_delete_scheduled_triggers", AsyncMock())
        with (
            patch(
                "syntara.workflows.services.workflow_service.workflow_validator.collect_findings",
                return_value=ValidationResult(is_valid=True, error_count=0, warning_count=0, findings=[]),
            ),
            patch("syntara.workflows.services.workflow_service.authorize", new_callable=AsyncMock) as authorize,
        ):
            authorize.return_value = MagicMock(allowed=True)
            await service.publish_workflow_version(workflow.id, 1)
            await _save_version(session, workflow, actor, definition, version=2, topic="published-orders")
            await service.publish_workflow_version(workflow.id, 2)
            await _save_version(session, workflow, actor, definition, version=3, topic="draft-orders")
            await service.unpublish_workflow(workflow.id)
            visibility.return_value = []
            visibility.reset_mock()
            authorize.reset_mock()
            authorize.return_value = MagicMock(allowed=allowed)
            version = 2 if target == "published" else 3
            if target == "draft" and not allowed:
                with pytest.raises(AuthorizationDeniedError):
                    await service.publish_workflow_version(workflow.id, version)
                await session.rollback()
            else:
                _, published, _ = await service.publish_workflow_version(workflow.id, version)
                assert published.version == version
                subscription = await session.get(EventSubscription, context.snapshot.subscription_id)
                assert subscription.published_version_id == published.id
            visibility.assert_not_awaited()
            if target == "published":
                authorize.assert_not_awaited()
            else:
                authorize.assert_awaited_once()
                assert authorize.await_args.args[2].action == "use"
                assert authorize.await_args.args[2].resource_id == str(context.snapshot.runtime_credential_id)
