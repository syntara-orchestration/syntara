"""Credential-reference resolution for Execution Plane commands."""

from typing import TYPE_CHECKING
from uuid import UUID

from execution_plane_client.commands.base import CommandPayload
from execution_plane_client.commands.credentials import CredentialResolveCluster, CredentialResolveWorkload
from execution_plane_client.commands.results import (
    CredentialResolveClusterCommandResult,
    CredentialResolveWorkloadCommandResult,
)
from execution_plane_client.errors import ProtocolConflict
from execution_plane_client.handlers import HandlingResult
from execution_plane_client.protocol import MessageEnvelope, ResourceReference
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.core.lib.encryption import EncryptionError
from syntara.core.services.secret_service import create_secret_service
from syntara.credentials.audit.credential import (
    CredentialClusterRequestedEvent,
    CredentialClusterResolutionFailedEvent,
    CredentialClusterResolvedEvent,
    CredentialWorkloadRequestedEvent,
    CredentialWorkloadResolutionFailedEvent,
    CredentialWorkloadResolvedEvent,
)
from syntara.credentials.lib.injector_resolver import InjectorResolver
from syntara.execution_plane.commands.activity_resolution import (
    CredentialResolutionStrategy,
    CredentialRuntimeContextResolutionStrategy,
)
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import (
    CommandResourceNotFoundError,
    CommandResourceStateError,
    CommandResourceStateReason,
)
from syntara.execution_plane.registry.repository import (
    execution_plane_plugin_credential_recipe_ids,
    get_execution_plane_plugin_by_node_type,
)
from syntara.integrations.exceptions import IntegrationCredentialNotFoundError
from syntara.integrations.lib.credential_resolver import fetch_credential_with_type
from syntara.integrations.lib.infrastructure_credentials import is_infrastructure_credential
from syntara.integrations.models.integration import Integration, IntegrationType
from syntara.workflow_core.models import NodeType
from syntara.workflows.models.workflow_definition import WorkflowNode

if TYPE_CHECKING:
    from syntara.workflow_core.models import CredentialBinding


class CredentialResolveClusterCommandHandler:
    """Resolve one opaque cluster credential reference into its credential document."""

    async def _load_integration(self, session: AsyncSession, resource_id: UUID) -> Integration | None:
        """Load the Integration that owns the requesting Execution Plane Cluster."""
        result = await session.exec(select(Integration).where(col(Integration.id) == resource_id))
        return result.one_or_none()

    async def _resolve_credential_document(self, session: AsyncSession, credential_ref: UUID) -> dict[str, str]:
        """Resolve an AO credential reference without logging or persisting its values."""
        try:
            credential, credential_type = await fetch_credential_with_type(session, credential_ref)
        except IntegrationCredentialNotFoundError as error:
            raise CommandResourceStateError(CommandResourceStateReason.CLUSTER_CREDENTIAL_UNAVAILABLE) from error
        if not credential.enabled:
            raise CommandResourceStateError(CommandResourceStateReason.CLUSTER_CREDENTIAL_DISABLED)
        secret_service = create_secret_service(session)
        try:
            secret_data = await secret_service.retrieve_secret(credential.secret_id)  # type: ignore[arg-type]
        except (EncryptionError, KeyError) as error:
            raise CommandResourceStateError(
                CommandResourceStateReason.CLUSTER_CREDENTIAL_STORAGE_UNAVAILABLE
            ) from error
        resolved = InjectorResolver.resolve(credential_type.injectors or {}, secret_data).extra_vars
        # Injector templates render absent secret fields as empty strings; a
        # token-only credential must not emit empty username/password keys,
        # because the command result contract requires non-empty values.
        document = {
            str(key): string_value
            for key, value in resolved.items()
            if value is not None and (string_value := str(value)) != ""
        }
        if not document:
            raise CommandResourceStateError(CommandResourceStateReason.CLUSTER_CREDENTIAL_EMPTY)
        return document

    async def _resolve_authorized_cluster_document(
        self, session: AsyncSession, resource_id: UUID, credential_ref: UUID
    ) -> dict[str, str]:
        """Resolve only the management credential bound to the requesting cluster."""
        integration = await self._load_integration(session, resource_id)
        if (
            integration is None
            or integration.integration_type != IntegrationType.OPENSHIFT
            or integration.management_credential_id != credential_ref
            or not integration.enabled
        ):
            raise CommandResourceStateError(CommandResourceStateReason.CLUSTER_INTEGRATION_INELIGIBLE)
        return await self._resolve_credential_document(session, credential_ref)

    async def handle(
        self, message: MessageEnvelope, payload: CommandPayload, context: AOCommandContext
    ) -> HandlingResult:
        """Return a correlated credential document without exposing resolution details."""
        if not isinstance(payload, CredentialResolveCluster):
            raise ProtocolConflict
        AuditEventDispatcher.dispatch(
            CredentialClusterRequestedEvent(
                credential_id=payload.credential_ref,
                integration_id=payload.resource_id,
                message_id=message.message_id,
                service_identity=message.source_id,
            )
        )
        try:
            credential = await self._resolve_authorized_cluster_document(
                context.session,
                payload.resource_id,
                payload.credential_ref,
            )
        except CommandResourceStateError as error:
            AuditEventDispatcher.dispatch(
                CredentialClusterResolutionFailedEvent(
                    credential_id=payload.credential_ref,
                    integration_id=payload.resource_id,
                    message_id=message.message_id,
                    service_identity=message.source_id,
                    error_type=type(error).__name__,
                    reason=error.detail,
                )
            )
            raise
        AuditEventDispatcher.dispatch(
            CredentialClusterResolvedEvent(
                credential_id=payload.credential_ref,
                integration_id=payload.resource_id,
                message_id=message.message_id,
                service_identity=message.source_id,
            )
        )
        return HandlingResult(
            resource=ResourceReference(kind="cluster", resource_id=payload.resource_id),
            result=CredentialResolveClusterCommandResult(credential=credential),
        )


class CredentialResolveWorkloadCommandHandler:
    """Resolve one credential for the active work item identified by work_item_id."""

    def __init__(self) -> None:
        """Instantiate runtime-context and Temporal activity resolution."""
        self._resolution_strategy: CredentialResolutionStrategy = CredentialRuntimeContextResolutionStrategy()

    def _binding_matches(self, node: WorkflowNode, payload: CredentialResolveWorkload) -> bool:
        """Check whether the requested recipe and reference are bound to the node."""
        bindings: list[CredentialBinding] = getattr(node.parameters, "credential_bindings", [])
        return any(
            binding.credential_recipe_id == payload.credential_recipe_id
            and binding.credential_ref == payload.credential_ref
            for binding in bindings
        )

    async def _recipe_is_plugin_reachable(self, session: AsyncSession, node: WorkflowNode, recipe_id: str) -> bool:
        """Check whether the node's plugin can request the bound recipe."""
        plugin = await get_execution_plane_plugin_by_node_type(session, NodeType(node.type))
        if plugin is None:
            return False
        try:
            recipe_ids = await execution_plane_plugin_credential_recipe_ids(session, plugin)
        except ValueError:
            return False
        return recipe_id in recipe_ids

    async def _legacy_binding_matches(
        self,
        session: AsyncSession,
        node: WorkflowNode,
        payload: CredentialResolveWorkload,
    ) -> bool:
        """Accept the node's legacy single credential when it maps to one recipe.

        Mirrors the dispatch-time ``legacy_credential_bindings`` conversion: a
        node configured with ``credential_id`` instead of explicit
        ``credential_bindings`` binds its single credential to the plugin
        Action's sole credential recipe.
        """
        legacy_credential_id = getattr(node.parameters, "credential_id", None)
        if legacy_credential_id is None or str(legacy_credential_id) != str(payload.credential_ref):
            return False
        plugin = await get_execution_plane_plugin_by_node_type(session, NodeType(node.type))
        if plugin is None:
            return False
        try:
            recipe_ids = await execution_plane_plugin_credential_recipe_ids(session, plugin)
        except ValueError:
            return False
        return len(recipe_ids) == 1 and recipe_ids[0] == payload.credential_recipe_id

    async def _resolve_authorized_workload_document(
        self,
        context: AOCommandContext,
        payload: CredentialResolveWorkload,
        work_item_id: UUID,
    ) -> dict[str, str]:
        """Resolve only a credential bound to the active work item and plugin recipe."""
        resolution = await self._resolution_strategy.resolve(
            context,
            work_item_id,
            payload.runtime_context,
        )
        if resolution is None:
            raise CommandResourceNotFoundError
        if resolution.temporal_activity_is_terminal:
            raise CommandResourceStateError(CommandResourceStateReason.WORK_ITEM_INELIGIBLE)
        if not self._binding_matches(resolution.node, payload) and not await self._legacy_binding_matches(
            context.session, resolution.node, payload
        ):
            raise CommandResourceStateError(CommandResourceStateReason.CREDENTIAL_NOT_BOUND)
        if not await self._recipe_is_plugin_reachable(context.session, resolution.node, payload.credential_recipe_id):
            raise CommandResourceStateError(CommandResourceStateReason.CREDENTIAL_RECIPE_UNAVAILABLE)
        return await self._resolve_credential_document(
            context.session,
            payload.credential_ref,
            resolution.execution.project_id,
        )

    async def _resolve_credential_document(
        self,
        session: AsyncSession,
        credential_ref: UUID,
        project_id: UUID,
    ) -> dict[str, str]:
        """Resolve a project-scoped credential into a flat string document."""
        try:
            credential, credential_type = await fetch_credential_with_type(session, credential_ref)
        except IntegrationCredentialNotFoundError as error:
            raise CommandResourceStateError(CommandResourceStateReason.PROJECT_CREDENTIAL_UNAVAILABLE) from error
        if credential.project_id != project_id or not credential.enabled:
            raise CommandResourceStateError(CommandResourceStateReason.PROJECT_CREDENTIAL_INVALID)
        if await is_infrastructure_credential(session, credential_ref):
            raise CommandResourceStateError(CommandResourceStateReason.PROJECT_CREDENTIAL_INFRASTRUCTURE)
        secret_service = create_secret_service(session)
        try:
            secret_data = await secret_service.retrieve_secret(credential.secret_id)  # type: ignore[arg-type]
        except (EncryptionError, KeyError) as error:
            raise CommandResourceStateError(
                CommandResourceStateReason.PROJECT_CREDENTIAL_STORAGE_UNAVAILABLE
            ) from error
        resolved = InjectorResolver.resolve(credential_type.injectors or {}, secret_data).extra_vars
        # Injector templates render absent secret fields as empty strings; a
        # token-only credential must not emit empty username/password keys,
        # because the command result contract requires non-empty values.
        document = {
            str(key): string_value
            for key, value in resolved.items()
            if value is not None and (string_value := str(value)) != ""
        }
        if not document:
            raise CommandResourceStateError(CommandResourceStateReason.PROJECT_CREDENTIAL_EMPTY)
        return document

    async def handle(
        self,
        message: MessageEnvelope,
        payload: CommandPayload,
        context: AOCommandContext,
    ) -> HandlingResult:
        """Resolve a credential only after validating its work-item binding."""
        if not isinstance(payload, CredentialResolveWorkload):
            raise ProtocolConflict
        work_item_id = payload.work_item_id
        AuditEventDispatcher.dispatch(
            CredentialWorkloadRequestedEvent(
                credential_id=payload.credential_ref,
                work_item_id=work_item_id,
                message_id=message.message_id,
                service_identity=message.source_id,
            )
        )
        try:
            credential = await self._resolve_authorized_workload_document(
                context,
                payload,
                work_item_id,
            )
        except (CommandResourceNotFoundError, CommandResourceStateError) as error:
            reason = error.detail if isinstance(error, CommandResourceStateError) else type(error).__name__
            AuditEventDispatcher.dispatch(
                CredentialWorkloadResolutionFailedEvent(
                    credential_id=payload.credential_ref,
                    work_item_id=work_item_id,
                    message_id=message.message_id,
                    service_identity=message.source_id,
                    error_type=type(error).__name__,
                    reason=reason,
                )
            )
            raise
        AuditEventDispatcher.dispatch(
            CredentialWorkloadResolvedEvent(
                credential_id=payload.credential_ref,
                work_item_id=work_item_id,
                message_id=message.message_id,
                service_identity=message.source_id,
            )
        )
        return HandlingResult(
            resource=ResourceReference(kind="work_item", resource_id=work_item_id),
            result=CredentialResolveWorkloadCommandResult(credential=credential),
        )
