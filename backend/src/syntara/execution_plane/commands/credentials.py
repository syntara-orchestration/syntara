"""Credential-reference resolution for Execution Plane commands."""

from collections.abc import Mapping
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
from pydantic import ValidationError
from sqlalchemy.orm import selectinload
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.lib.encryption import EncryptionError
from syntara.core.services.secret_service import create_secret_service
from syntara.credentials.lib.injector_resolver import InjectorResolver
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import CommandResourceNotFoundError, CommandResourceStateError
from syntara.execution_plane.registry.repository import (
    execution_plane_plugin_credential_recipe_ids,
    get_execution_plane_plugin_by_node_type,
)
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.integrations.exceptions import IntegrationCredentialNotFoundError
from syntara.integrations.lib.credential_resolver import fetch_credential_with_type
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import strip_loop_iteration_suffixes
from syntara.workflows.models.activity_execution import TERMINAL_ACTIVITY_STATUSES, ActivityExecution
from syntara.workflows.models.execution import Execution
from syntara.workflows.models.workflow_definition import WorkflowDefinition, WorkflowNode

if TYPE_CHECKING:
    from syntara.workflow_core.models import CredentialBinding

# Wire-format separator for per-iteration composite activity names
# (e.g. "body-1#iter-2"); mirrors activity_execution_sync.
_COMPOSITE_ITER_SEP = "#iter-"


class CredentialResolveClusterCommandHandler:
    """Resolve one opaque cluster credential reference into its credential document."""

    async def _resolve_credential_document(self, session: AsyncSession, credential_ref: UUID) -> dict[str, str]:
        """Resolve an AO credential reference without logging or persisting its values."""
        try:
            credential, credential_type = await fetch_credential_with_type(session, credential_ref)
        except IntegrationCredentialNotFoundError as error:
            raise CommandResourceStateError from error
        if not credential.enabled:
            raise CommandResourceStateError
        secret_service = create_secret_service(session)
        try:
            secret_data = await secret_service.retrieve_secret(credential.secret_id)  # type: ignore[arg-type]
        except (EncryptionError, KeyError) as error:
            raise CommandResourceStateError from error
        resolved = InjectorResolver.resolve(credential_type.injectors or {}, secret_data).extra_vars
        # Injector templates render absent secret fields as empty strings; a
        # token-only credential must not emit empty username/password keys,
        # because the command result contract requires non-empty values.
        document = {str(key): str(value) for key, value in resolved.items() if value not in (None, "")}
        if not document:
            raise CommandResourceStateError
        return document

    async def handle(
        self, message: MessageEnvelope, payload: CommandPayload, context: AOCommandContext
    ) -> HandlingResult:
        """Return a correlated credential document without exposing resolution details."""
        del message
        if not isinstance(payload, CredentialResolveCluster):
            raise ProtocolConflict
        credential = await self._resolve_credential_document(context.session, payload.credential_ref)
        return HandlingResult(
            resource=None,
            result=CredentialResolveClusterCommandResult(credential=credential),
        )


class CredentialResolveWorkloadCommandHandler:
    """Resolve one credential for the active work item identified by work_item_id."""

    async def _load_activity(self, session: AsyncSession, work_item_id: UUID) -> ActivityExecution | None:
        """Load the activity and its execution/workflow version in one query."""
        result = await session.exec(
            select(ActivityExecution)
            .where(col(ActivityExecution.id) == work_item_id)
            .options(
                selectinload(ActivityExecution.execution).selectinload(Execution.workflow_version),  # type: ignore[arg-type]
            )
        )
        return result.one_or_none()

    async def _load_loop_activity(
        self,
        session: AsyncSession,
        work_item_id: UUID,
        runtime_context: Mapping[str, object] | None,
    ) -> ActivityExecution | None:
        """Load loop-body work whose canvas row uses a different primary key.

        Loop iterations dispatch under a work-item ID derived from Temporal's
        suffixed activity ID, while the activity sync layer stores the first
        iteration under the canvas row and each later iteration under a
        composite ``{canvas}#iter-N`` row with a generated ID (N is the sync
        layer's re-schedule counter, not the Temporal loop index). Mirror the
        completion command's correlation through the echoed runtime context,
        then select the current iteration row: the running row with the
        highest iteration number, falling back to the base row.
        """
        execution_id = runtime_context.get("execution_id") if runtime_context else None
        temporal_activity_id = runtime_context.get("temporal_activity_id") if runtime_context else None
        if not isinstance(execution_id, str) or not isinstance(temporal_activity_id, str):
            return None
        try:
            execution_uuid = UUID(execution_id)
        except ValueError:
            return None
        if work_item_id != execution_plane_work_item_id(execution_uuid, temporal_activity_id):
            return None
        base_activity_id = strip_loop_iteration_suffixes(temporal_activity_id)
        result = await session.exec(
            select(ActivityExecution)
            .where(
                col(ActivityExecution.execution_id) == execution_uuid,
                (col(ActivityExecution.activity_name) == base_activity_id)
                | (col(ActivityExecution.activity_name).startswith(f"{base_activity_id}{_COMPOSITE_ITER_SEP}")),
            )
            .options(
                selectinload(ActivityExecution.execution).selectinload(Execution.workflow_version),  # type: ignore[arg-type]
            )
        )
        rows = result.all()
        if not rows:
            return None
        # The current iteration is the running row; once every row is
        # terminal, return the latest so the caller's terminal-status check
        # rejects with a state error instead of a spurious not-found.
        running = [row for row in rows if row.status not in TERMINAL_ACTIVITY_STATUSES]
        candidates = running or rows
        return max(candidates, key=lambda row: row.iteration or 0)

    def _node_for_activity(self, activity: ActivityExecution) -> WorkflowNode:
        """Return the workflow node whose deterministic UUID matches the activity."""
        execution = activity.execution
        workflow_version = execution.workflow_version
        try:
            definition = WorkflowDefinition.model_validate(workflow_version.workflow_definition)
        except ValidationError as error:
            raise CommandResourceStateError from error
        # Composite loop rows carry a generated primary key and a composite
        # activity_name (``{canvas}#iter-N``); match the node by the canvas ID
        # with the iteration suffix stripped. Non-loop rows also match through
        # their derived work-item primary key.
        canvas_name = activity.activity_name.split(_COMPOSITE_ITER_SEP)[0]
        for node in definition.nodes:
            if node.id == canvas_name or execution_plane_work_item_id(execution.id, node.id) == activity.id:
                return node
        raise CommandResourceStateError

    def _binding_matches(self, node: WorkflowNode, payload: CredentialResolveWorkload) -> bool:
        """Check whether the requested recipe and reference are bound to the node."""
        bindings: list[CredentialBinding] = getattr(node.parameters, "credential_bindings", [])
        return any(
            binding.credential_recipe_id == payload.credential_recipe_id
            and binding.credential_ref == payload.credential_ref
            for binding in bindings
        )

    async def _legacy_binding_matches(
        self,
        session: AsyncSession,
        activity: ActivityExecution,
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
        plugin = await get_execution_plane_plugin_by_node_type(session, activity.node_type)
        if plugin is None:
            return False
        try:
            recipe_ids = await execution_plane_plugin_credential_recipe_ids(session, plugin)
        except ValueError:
            return False
        return len(recipe_ids) == 1 and recipe_ids[0] == payload.credential_recipe_id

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
            raise CommandResourceStateError from error
        if credential.project_id != project_id or not credential.enabled:
            raise CommandResourceStateError
        secret_service = create_secret_service(session)
        try:
            secret_data = await secret_service.retrieve_secret(credential.secret_id)  # type: ignore[arg-type]
        except (EncryptionError, KeyError) as error:
            raise CommandResourceStateError from error
        resolved = InjectorResolver.resolve(credential_type.injectors or {}, secret_data).extra_vars
        # Injector templates render absent secret fields as empty strings; a
        # token-only credential must not emit empty username/password keys,
        # because the command result contract requires non-empty values.
        document = {str(key): str(value) for key, value in resolved.items() if value not in (None, "")}
        if not document:
            raise CommandResourceStateError
        return document

    async def handle(
        self,
        message: MessageEnvelope,
        payload: CommandPayload,
        context: AOCommandContext,
    ) -> HandlingResult:
        """Resolve a credential only after validating its work-item binding."""
        del message
        if not isinstance(payload, CredentialResolveWorkload):
            raise ProtocolConflict
        work_item_id = payload.work_item_id
        activity = await self._load_activity(context.session, work_item_id)
        if activity is None:
            # Loop iterations dispatch under a work-item ID derived from the
            # suffixed Temporal activity ID; correlate through the echoed
            # runtime context before giving up.
            activity = await self._load_loop_activity(context.session, work_item_id, payload.runtime_context)
        if activity is None:
            raise CommandResourceNotFoundError
        if activity.status in TERMINAL_ACTIVITY_STATUSES:
            raise CommandResourceStateError
        node = self._node_for_activity(activity)
        if not self._binding_matches(node, payload) and not await self._legacy_binding_matches(
            context.session, activity, node, payload
        ):
            raise CommandResourceStateError
        credential = await self._resolve_credential_document(
            context.session,
            payload.credential_ref,
            activity.execution.project_id,
        )
        return HandlingResult(
            resource=ResourceReference(kind="work_item", resource_id=work_item_id),
            result=CredentialResolveWorkloadCommandResult(credential=credential),
        )
