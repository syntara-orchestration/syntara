"""Workflow service layer for business logic.

This service encapsulates workflow-related business logic, separating it from
HTTP/API concerns in the FastAPI endpoints.
"""

import asyncio
import json
import threading
from collections.abc import Iterable, Mapping, Sequence
from copy import deepcopy
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

import structlog
from sqlalchemy import bindparam, or_, text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlmodel import col, func, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.audit.truncation import DEFAULT_MAX_PAYLOAD_BYTES
from syntara.authz.engine import AllowedProjectsResult, AuthzRequest, authorize
from syntara.authz.evaluator import AuthzEvaluator
from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.authz.models import Project
from syntara.core.database.session import AsyncSessionLocal
from syntara.core.exceptions import SafeValueError, assert_project_id_unchanged
from syntara.core.models import User
from syntara.core.services import BaseService
from syntara.core.services.extensions import ConvertResourceMixin
from syntara.core.services.user_reference_resolution import UserReferenceResolverMixin
from syntara.credentials.lib.auth_types import AUTH_TYPE_URL
from syntara.credentials.models.credential import Credential
from syntara.credentials.models.credential_type import CredentialType
from syntara.execution_plane.deletion import delete_execution_plane_work_items
from syntara.execution_plane.registry.repository import (
    execution_plane_plugin_credential_recipe_ids,
    get_execution_plane_plugin_by_node_type,
)
from syntara.execution_plane.target_validation import validate_execution_targets_for_authoring
from syntara.integrations.lib.infrastructure_credentials import (
    INFRASTRUCTURE_CREDENTIAL_MESSAGE,
    find_infrastructure_credential_ids,
)
from syntara.metrics.dependencies import get_metrics_recorder
from syntara.metrics.types import ComponentLabel, MetricType
from syntara.workflow_core.models import TEMPLATE_PATTERN, NodeType, SubWorkflowExecutorParameters
from syntara.workflows.audit.workflow_lifecycle import WorkflowAction, WorkflowLifecycleEvent
from syntara.workflows.audit.workflow_version import (
    WorkflowVersionCreatedEvent,
    WorkflowVersionExportedEvent,
    WorkflowVersionPublishedEvent,
    WorkflowVersionRestoredEvent,
    WorkflowVersionUnpublishedEvent,
)
from syntara.workflows.exceptions import (
    BuiltinWorkflowDeleteError,
    BuiltinWorkflowModifyError,
    ScheduledTriggerSyncError,
    WorkflowHasActiveExecutionsError,
    WorkflowNameConflictError,
    WorkflowNotFoundError,
    WorkflowNotPublishedError,
    WorkflowPublishTriggerRemovalConfirmationError,
    WorkflowPublishValidationError,
    WorkflowReferencedByPublishedParentsError,
    WorkflowVersionConflictError,
    WorkflowVersionNotFoundError,
)
from syntara.workflows.models import (
    Workflow,
    WorkflowInvocationSchemaRead,
    WorkflowInvocationTriggerSchema,
    WorkflowListResponse,
    WorkflowRead,
    WorkflowReferenceRead,
    WorkflowUsedByCount,
    WorkflowUsedByCountsResponse,
    WorkflowUsedByResponse,
    WorkflowUsedByRow,
    WorkflowVersion,
)
from syntara.workflows.models.execution import TERMINAL_EXECUTION_STATUSES, Execution
from syntara.workflows.models.validation_finding import (
    ValidationCategory,
    ValidationFinding,
    ValidationResult,
    ValidationSeverity,
)
from syntara.workflows.models.workflow_definition import WorkflowDefinition
from syntara.workflows.models.workflow_publish_event import PublishAction, WorkflowPublishEvent
from syntara.workflows.services.form_response_schema import prepare_workflow_definition_for_persistence
from syntara.workflows.services.scheduled_trigger_service import ScheduledTriggerService
from syntara.workflows.services.webhook_trigger_service import WEBHOOK_TRIGGER_TYPES, WebhookTriggerService
from syntara.workflows.services.workflow_diff import generate_change_summary
from syntara.workflows.validators import (
    canonicalize_empty_tool_selections,
    get_system_continue_on_failure,
    has_empty_tool_selection,
    validate_self_referencing_subworkflows,
    validate_subworkflow_project_references,
    validate_workflow_references,
    validate_workflow_service_accounts,
    workflow_validator,
)

if TYPE_CHECKING:
    from sqlalchemy import ColumnElement

    from syntara.workflows.models import WorkflowVersionListResponse, WorkflowVersionRead
    from syntara.workflows.utils.serialization import VersionPublishTimestamps

logger = structlog.stdlib.get_logger(__name__)

# Strong refs so the event loop does not GC detached schedule-delete tasks.
_pending_schedule_delete_tasks: set[asyncio.Task[None]] = set()
_SCHEDULE_DELETE_TASK_PREFIX = "delete-scheduled-triggers-"


def _findings_with_empty_workflow_error(
    result: ValidationResult,
    definition: dict[str, Any],
) -> ValidationResult:
    """Include the missing-node finding when a workflow has no nodes."""
    if len(definition.get("nodes", [])) == 0:
        return ValidationResult.from_findings(
            [
                *result.findings,
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.missing_field,
                    message="Workflow must have at least one step",
                ),
            ]
        )
    return result


def _on_schedule_delete_done(task: asyncio.Task[None]) -> None:
    """Drop the strong ref and log failures the coroutine did not swallow."""
    _pending_schedule_delete_tasks.discard(task)
    if task.cancelled():
        return
    exc = task.exception()
    if exc is None:
        return
    logger.warning(
        "Best-effort scheduled trigger deletion failed — reconciliation worker will clean up orphans",
        error=str(exc),
        exc_info=(type(exc), exc, exc.__traceback__),
    )


def _has_safe_subworkflow_reference_structure(workflow_definition: Mapping[str, Any]) -> bool:
    """Return whether Sub-workflow checks can safely inspect candidate nodes."""
    nodes = workflow_definition.get("nodes")
    return isinstance(nodes, list) and all(
        isinstance(node, Mapping) and ("parameters" not in node or isinstance(node["parameters"], Mapping))
        for node in nodes
    )


def _has_safe_workflow_reference_structure(workflow_definition: Mapping[str, Any]) -> bool:
    """Return whether external-reference checks can safely inspect graph elements."""
    triggers = workflow_definition.get("triggers")
    return (
        _has_safe_subworkflow_reference_structure(workflow_definition)
        and isinstance(triggers, list)
        and all(
            isinstance(trigger, Mapping) and ("parameters" not in trigger or isinstance(trigger["parameters"], Mapping))
            for trigger in triggers
        )
    )


def _is_optional_string(value: object) -> bool:
    return value is None or isinstance(value, str)


def _subworkflow_node_references_child(
    node: Mapping[str, Any], child_workflow_id: UUID, changed_trigger_ids: set[str]
) -> bool:
    """Return True if ``node`` is a sub_workflow step referencing ``child_workflow_id``.

    Safe, canonical comparison (D8/D10): the stored ``workflow_id`` is parsed the same way the
    cycle validator does. ``parse_workflow_id`` tolerates case but rejects truly non-canonical or
    malformed values, matching the case-insensitive SQL pre-filter so the Used-By count,
    delete/publish gate and the preview list agree. Missing/non-string or malformed references,
    and (when a trigger filter is active) a step selecting an unchanged trigger, do not match.
    """
    if node.get("type") != NodeType.SUB_WORKFLOW.value:
        return False
    parameters = node.get("parameters")
    if not isinstance(parameters, dict):
        return False
    raw_workflow_id = parameters.get("workflow_id")
    if not isinstance(raw_workflow_id, str):
        return False
    try:
        referenced_workflow_id = SubWorkflowExecutorParameters.parse_workflow_id(raw_workflow_id)
    except ValueError:
        return False
    if referenced_workflow_id != child_workflow_id:
        return False
    selected_trigger_id = parameters.get("trigger_node_id")
    return not (isinstance(selected_trigger_id, str) and selected_trigger_id not in changed_trigger_ids)


def _matching_subworkflow_steps(
    workflow_definition: object, child_workflow_id: UUID, changed_trigger_ids: set[str]
) -> list[tuple[str, str | None]]:
    """Extract (step_id, step_name) for each matching sub_workflow step in a parent definition."""
    nodes = workflow_definition.get("nodes", []) if isinstance(workflow_definition, dict) else []
    if not isinstance(nodes, list):
        return []
    steps: list[tuple[str, str | None]] = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        if not _subworkflow_node_references_child(node, child_workflow_id, changed_trigger_ids):
            continue
        node_name = node.get("name")
        steps.append((str(node.get("id", "")), node_name if isinstance(node_name, str) else None))
    return steps


def _has_safe_node_external_references(node: Mapping[str, Any]) -> bool:
    parameters = node.get("parameters", {})
    if not all(_is_optional_string(parameters.get(field_name)) for field_name in ("integration_id", "llm_model_id")):
        return False
    connections = parameters.get("integration_connections")
    if connections is not None and (
        not isinstance(connections, list) or any(not isinstance(connection, Mapping) for connection in connections)
    ):
        return False
    if isinstance(connections, list) and any(
        not _is_optional_string(connection.get("integration_id")) for connection in connections
    ):
        return False
    selections = parameters.get("tool_selections")
    return selections is None or (
        isinstance(selections, list) and all(isinstance(selection, str) for selection in selections)
    )


def _has_safe_trigger_external_references(trigger: Mapping[str, Any]) -> bool:
    if trigger.get("type") not in {"webhook_trigger", "eda_trigger"}:
        return True
    parameters = trigger.get("parameters", {})
    service_account_ids = parameters.get("authorized_service_account_ids")
    return service_account_ids is None or (
        isinstance(service_account_ids, list) and all(isinstance(account_id, str) for account_id in service_account_ids)
    )


def _has_safe_external_reference_structure(workflow_definition: Mapping[str, Any]) -> bool:
    """Guard external-resource validation against malformed draft-only fields."""
    if not _has_safe_workflow_reference_structure(workflow_definition):
        return False
    return all(_has_safe_node_external_references(node) for node in workflow_definition.get("nodes", [])) and all(
        _has_safe_trigger_external_references(trigger) for trigger in workflow_definition.get("triggers", [])
    )


# Running counters for workflow creation success rate (FR-010).
_workflow_creation_counts: list[int] = [0, 0]  # [successes, total]


def _chunk_referencing_parent_details(
    *,
    target_workflow_name: str,
    project_id: UUID | None,
    parent_ids: list[UUID],
    parent_names: list[str] | None,
) -> tuple[list[tuple[list[UUID], list[str] | None]], UUID | None]:
    """Split published-parent references into bounded audit payloads without truncating values."""
    if not parent_ids:
        return [], None

    batch_id = uuid4()
    safe_names = (
        [
            parent_names[index] if index < len(parent_names) else str(parent_id)
            for index, parent_id in enumerate(parent_ids)
        ]
        if parent_names is not None
        else None
    )
    chunks: list[tuple[list[UUID], list[str] | None]] = []
    current_ids: list[UUID] = []
    current_names: list[str] | None = [] if safe_names is not None else None
    total_count = len(parent_ids)
    max_chunk_bytes = DEFAULT_MAX_PAYLOAD_BYTES - 512

    def serialized_size(ids: list[UUID], names: list[str] | None) -> int:
        payload = {
            "data_type": "workflow-lifecycle",
            "action": WorkflowAction.DELETED.value,
            "workflow_name": target_workflow_name,
            "project_id": str(project_id) if project_id is not None else None,
            # Reserve for the maximum configured cluster_id, including JSON escaping.
            "cluster_id": "😀" * 255,
            "referencing_parent_ids": [str(parent_id) for parent_id in ids],
            "referencing_parent_count": total_count,
            "referencing_parent_batch_id": str(batch_id),
            "referencing_parent_chunk_index": 999_999,
            "referencing_parent_chunk_count": 999_999,
        }
        if names is not None:
            payload["referencing_parent_names"] = names
        return len(json.dumps(payload, default=str).encode())

    for index, parent_id in enumerate(parent_ids):
        candidate_ids = [*current_ids, parent_id]
        candidate_names = (
            [*current_names, safe_names[index]] if current_names is not None and safe_names is not None else None
        )
        if current_ids and serialized_size(candidate_ids, candidate_names) > max_chunk_bytes:
            chunks.append((current_ids, current_names))
            current_ids = [parent_id]
            current_names = [safe_names[index]] if safe_names is not None else None
        else:
            current_ids = candidate_ids
            current_names = candidate_names
    chunks.append((current_ids, current_names))
    return chunks, batch_id if len(chunks) > 1 else None


# Thread lock to protect counter from race conditions during concurrent access
_workflow_creation_lock = threading.Lock()


def reset_workflow_creation_counters() -> None:
    """Clear the workflow creation counters (testing helper)."""
    with _workflow_creation_lock:
        _workflow_creation_counts[:] = [0, 0]


def _has_validation_issues(result: ValidationResult) -> bool:
    """Return True when the validation result has errors or warnings."""
    return result.error_count > 0 or result.warning_count > 0


def _has_blocking_publish_findings(
    definition_findings: list[ValidationFinding],
    subworkflow_findings: list[ValidationFinding],
) -> bool:
    """Require clean definition and Sub-workflow validation before publishing."""
    return bool(definition_findings) or bool(subworkflow_findings)


class WorkflowConvertResourceMixin(ConvertResourceMixin):
    """Workflow-specific resource conversion to WorkflowRead format."""

    def convert_resource(self, resource: Workflow) -> WorkflowRead:  # type: ignore[override]
        """Convert Workflow to WorkflowRead format."""
        return WorkflowRead.model_validate(resource)


class WorkflowService(UserReferenceResolverMixin, BaseService):
    """Service for workflow business logic.

    This service encapsulates all workflow-related business operations,
    including CRUD operations, validation, and version management.
    """

    def __init__(self, session: AsyncSession, user: User, opa_client: AuthzEvaluator | None = None) -> None:
        """Initialize WorkflowService with database session and user context."""
        super().__init__(session, user, convert_resource_mixin=WorkflowConvertResourceMixin())
        self.opa_client = opa_client
        self._audit_actor_id = user.id

    def _emit_lifecycle_event(
        self,
        *,
        workflow_id: UUID,
        workflow_name: str,
        action: WorkflowAction,
        version: int | None = None,
        project_id: UUID | None = None,
        error_type: str | None = None,
        referencing_parent_ids: list[UUID] | None = None,
        referencing_parent_names: list[str] | None = None,
        new_version_created: bool = False,
        change_summary: dict[str, Any] | None = None,
        user_id: UUID | None = None,
    ) -> None:
        actor_id = user_id if user_id is not None else self._audit_actor_id
        if action == WorkflowAction.DELETED and referencing_parent_ids:
            total = len(referencing_parent_ids)
            reference_chunks, batch_id = _chunk_referencing_parent_details(
                target_workflow_name=workflow_name,
                project_id=project_id,
                parent_ids=referencing_parent_ids,
                parent_names=referencing_parent_names,
            )
            chunk_count = len(reference_chunks)
            for chunk_index, (ids_chunk, names_chunk) in enumerate(reference_chunks, start=1):
                AuditEventDispatcher.dispatch(
                    WorkflowLifecycleEvent(
                        workflow_id=workflow_id,
                        workflow_name=workflow_name,
                        action=action,
                        actor_id=actor_id,
                        version=version,
                        project_id=project_id,
                        error_type=error_type,
                        referencing_parent_ids=ids_chunk,
                        referencing_parent_names=names_chunk,
                        referencing_parent_total_count=total,
                        referencing_parent_batch_id=batch_id,
                        referencing_parent_chunk_index=chunk_index if chunk_count > 1 else None,
                        referencing_parent_chunk_count=chunk_count if chunk_count > 1 else None,
                    )
                )
        else:
            AuditEventDispatcher.dispatch(
                WorkflowLifecycleEvent(
                    workflow_id=workflow_id,
                    workflow_name=workflow_name,
                    action=action,
                    actor_id=actor_id,
                    version=version,
                    project_id=project_id,
                    error_type=error_type,
                    referencing_parent_ids=referencing_parent_ids,
                    referencing_parent_names=referencing_parent_names,
                )
            )
        if new_version_created and version is not None:
            AuditEventDispatcher.dispatch(
                WorkflowVersionCreatedEvent(
                    workflow_id=workflow_id,
                    workflow_name=workflow_name,
                    version=version,
                    change_summary=change_summary,
                    user_id=actor_id,
                )
            )

    def _emit_version_published_audit(
        self,
        *,
        workflow_id: UUID,
        version: int,
        workflow_name: str,
        project_id: UUID | None,
        published_version_id: UUID,
        user_id: UUID,
        referencing_parent_ids: list[UUID] | None = None,
        referencing_parent_names: list[str] | None = None,
    ) -> None:
        """Dispatch publish audit records, chunking parent references to protect the payload limit."""
        if not referencing_parent_ids:
            AuditEventDispatcher.dispatch(
                WorkflowVersionPublishedEvent(
                    workflow_id=workflow_id,
                    version=version,
                    workflow_name=workflow_name,
                    project_id=project_id,
                    published_version_id=published_version_id,
                    user_id=user_id,
                )
            )
            return

        total = len(referencing_parent_ids)
        reference_chunks, batch_id = _chunk_referencing_parent_details(
            target_workflow_name=workflow_name,
            project_id=project_id,
            parent_ids=referencing_parent_ids,
            parent_names=referencing_parent_names,
        )
        chunk_count = len(reference_chunks)
        for chunk_index, (ids_chunk, names_chunk) in enumerate(reference_chunks, start=1):
            AuditEventDispatcher.dispatch(
                WorkflowVersionPublishedEvent(
                    workflow_id=workflow_id,
                    version=version,
                    workflow_name=workflow_name,
                    project_id=project_id,
                    published_version_id=published_version_id,
                    user_id=user_id,
                    referencing_parent_ids=ids_chunk,
                    referencing_parent_names=names_chunk,
                    referencing_parent_total_count=total,
                    referencing_parent_batch_id=batch_id,
                    referencing_parent_chunk_index=chunk_index if chunk_count > 1 else None,
                    referencing_parent_chunk_count=chunk_count if chunk_count > 1 else None,
                )
            )

    async def _sync_all_trigger_types(
        self,
        webhook_service: WebhookTriggerService,
        workflow_id: UUID,
        workflow_definition: dict[str, Any],
        *,
        is_enabled: bool,
    ) -> None:
        for trigger_type in WEBHOOK_TRIGGER_TYPES:
            await webhook_service.sync_webhook_triggers(
                workflow_id=workflow_id,
                workflow_definition=workflow_definition,
                is_enabled=is_enabled,
                trigger_type=trigger_type,
            )

    async def _get_version_or_none(self, workflow_id: UUID, version: int) -> WorkflowVersion | None:
        """Fetch a single workflow version by workflow ID and version number."""
        result = await self.session.exec(
            select(WorkflowVersion).filter(
                WorkflowVersion.workflow_id == workflow_id,  # type: ignore[arg-type]
                WorkflowVersion.version == version,  # type: ignore[arg-type]
            )
        )
        return result.one_or_none()

    async def _create_version_record(
        self,
        workflow: Workflow,
        workflow_definition: dict[str, Any],
        change_description: str | None,
    ) -> WorkflowVersion | None:
        """Create a new version record without validation.

        Includes change detection — skips creation if the definition
        matches the current version. Callers are responsible for
        validation.
        """
        current_version = await self._get_version_or_none(workflow.id, workflow.current_version)

        if current_version:
            try:
                stored_normalized = WorkflowDefinition.model_validate(current_version.workflow_definition).model_dump(
                    mode="json", exclude_defaults=True
                )
            except Exception:  # noqa: BLE001
                stored_normalized = current_version.workflow_definition
            if stored_normalized == workflow_definition:
                return None

        count_result = await self.session.exec(
            select(func.max(WorkflowVersion.version)).filter(
                WorkflowVersion.workflow_id == workflow.id  # type: ignore[arg-type]
            )
        )
        max_version = count_result.one()
        next_version = (max_version or 0) + 1

        schema_version = workflow_definition.get("schema_version")
        new_version = WorkflowVersion(
            id=uuid4(),
            workflow_id=workflow.id,
            version=next_version,
            schema_version=schema_version,
            workflow_definition=workflow_definition,
            change_description=change_description or f"Version {next_version}",
            created_by=self.user.id,
        )

        workflow.current_version = next_version
        self.session.add(new_version)
        return new_version

    async def _create_and_flush_version(
        self,
        workflow: Workflow,
        fallback: WorkflowVersion,
        workflow_definition: dict[str, Any],
        change_description: str | None,
    ) -> WorkflowVersion:
        """Create a new version and flush, returning it or *fallback* if unchanged."""
        new_version = await self._create_version_record(
            workflow,
            workflow_definition=workflow_definition,
            change_description=change_description,
        )
        if new_version:
            await self.session.flush()
            return new_version
        return fallback

    @staticmethod
    async def _sync_scheduled_triggers(
        workflow_id: UUID,
        workflow_definition: dict[str, Any],
    ) -> None:
        """Create/update Temporal Schedules for scheduled trigger nodes.

        Only called on publish.  Unpublish and delete use
        ``_schedule_trigger_deletion`` for best-effort cleanup; the
        schedule reconciliation worker handles any orphans that remain
        when Temporal is unreachable.
        """
        scheduled_service = ScheduledTriggerService()
        await scheduled_service.sync_scheduled_triggers(
            workflow_id=str(workflow_id),
            workflow_definition=workflow_definition,
        )

    @staticmethod
    def _schedule_trigger_deletion(workflow_id: UUID) -> asyncio.Task[None] | None:
        """Start Temporal schedule deletion without holding the HTTP request.

        Must not use ``asyncio.timeout`` on this work: cancelling an
        in-flight ``Client.connect`` can still interrupt cleanup.
        Connect no longer holds ``_client_lock``, but the HTTP handler
        must not wait on or cancel the task. Must not use Starlette
        ``BackgroundTasks`` either: those keep the ASGI connection open
        until they finish, which is the nginx 504 (AAP-87692).

        The task is allowed to outlive the request. The schedule
        reconciliation worker is the backstop if the process dies first.
        """
        try:
            task = asyncio.create_task(
                WorkflowService._delete_scheduled_triggers(workflow_id),
                name=f"{_SCHEDULE_DELETE_TASK_PREFIX}{workflow_id}",
            )
        except RuntimeError:
            logger.warning(
                "Could not start scheduled trigger deletion — reconciliation worker will clean up orphans",
                workflow_id=str(workflow_id),
                exc_info=True,
            )
            return None
        _pending_schedule_delete_tasks.add(task)
        task.add_done_callback(_on_schedule_delete_done)
        return task

    @staticmethod
    async def _workflow_is_published(workflow_id: UUID) -> bool:
        """Return True when detached cleanup must not delete Temporal schedules.

        Opens a new session so this can run after the request session is
        closed. If the workflow was republished before cleanup ran, schedules
        must be kept. DB errors fail closed (skip delete) so a transient read
        failure cannot wipe a republish; the reconciler removes orphans.
        """
        try:
            async with AsyncSessionLocal() as session:
                workflow = await session.get(Workflow, workflow_id)
        except Exception:  # noqa: BLE001
            logger.warning(
                "Could not read workflow state before schedule deletion — skipping cleanup",
                workflow_id=str(workflow_id),
                exc_info=True,
            )
            return True
        return workflow is not None and workflow.published_version_id is not None

    @staticmethod
    async def _delete_scheduled_triggers(workflow_id: UUID) -> None:
        """Best-effort deletion of Temporal Schedules for a workflow.

        Swallows errors so a detached unpublish/delete task cannot fail
        the already-committed database change. Skips deletion when a later
        publish won the race. Re-checks after connect; list/delete re-check
        via ``should_abort`` so a republish during those calls keeps the
        new schedules. The schedule reconciliation worker will clean up
        any orphans that remain when Temporal is unreachable or the
        process dies before this task finishes.
        """
        try:
            if await WorkflowService._workflow_is_published(workflow_id):
                logger.info(
                    "Skipping scheduled trigger deletion because the workflow is published",
                    workflow_id=str(workflow_id),
                )
                return
            scheduled_service = ScheduledTriggerService()
            # Wait for connect first. A slow Temporal handshake is the
            # republish window; re-check before listing/deleting schedules.
            await scheduled_service.get_client()
            if await WorkflowService._workflow_is_published(workflow_id):
                logger.info(
                    "Skipping scheduled trigger deletion because the workflow is published",
                    workflow_id=str(workflow_id),
                )
                return

            async def _abort_if_republished() -> bool:
                return await WorkflowService._workflow_is_published(workflow_id)

            await scheduled_service.delete_triggers_for_workflow(
                workflow_id=str(workflow_id),
                should_abort=_abort_if_republished,
            )
        except Exception:  # noqa: BLE001
            logger.warning(
                "Best-effort scheduled trigger deletion failed — reconciliation worker will clean up orphans",
                workflow_id=str(workflow_id),
                exc_info=True,
            )

    @staticmethod
    def _extract_credential_ids(workflow_definition: dict[str, Any]) -> set[str]:
        """Return the set of credential UUIDs referenced in workflow node parameters.

        Extracts from:
        - node.parameters.credential_id (HTTP request, AAP, etc.)
        - node.parameters.integration_connections[].credential_id (Task Agent)
        - node.parameters.credential_bindings[].credential_ref
        """
        cred_ids: set[str] = set()
        for node in workflow_definition.get("nodes", []):
            params = node.get("parameters", {})
            if cred_id := params.get("credential_id"):
                cred_ids.add(cred_id)
            for conn in params.get("integration_connections") or []:
                if cred_id := conn.get("credential_id"):
                    cred_ids.add(cred_id)
            for binding in params.get("credential_bindings") or []:
                if not isinstance(binding, dict):
                    logger.warning(
                        "Invalid credential binding shape",
                        node_id=node.get("id"),
                        binding_type=type(binding).__name__,
                    )
                    continue
                if cred_id := binding.get("credential_ref"):
                    cred_ids.add(str(cred_id))
        return cred_ids

    async def _validate_credential_project_scope(
        self,
        workflow_definition: dict[str, Any],
        project_id: UUID,
        previous_credential_ids: set[str] | None = None,
    ) -> None:
        """Validate credential references: project scope and credential:use authorization.

        Checks two things:
        1. All referenced credentials exist and belong to the specified project.
        2. The current user has credential:use permission on newly added credentials
           (diff-based: skips credentials already present in the previous version).

        Args:
            workflow_definition: The workflow definition containing node parameters.
            project_id: The project the workflow belongs to.
            previous_credential_ids: Credential IDs from the previous version
                (None for new workflows — all credentials treated as new).

        Raises:
            SafeValueError: If any credential is missing or in the wrong project.
            AuthorizationDeniedError: If the user lacks credential:use on a new credential.

        """
        credential_ids = self._extract_credential_ids(workflow_definition)

        if not credential_ids:
            return

        stmt = select(Credential.id, Credential.project_id).where(
            Credential.id.in_(credential_ids),  # type: ignore[attr-defined]
        )
        result = await self.session.exec(stmt)
        rows = result.all()

        found_ids = {str(row[0]) for row in rows}
        missing = credential_ids - found_ids
        wrong_project = any(row[1] != project_id for row in rows)

        if missing or wrong_project:
            msg = "One or more credential references are invalid or belong to a different project."
            raise SafeValueError(msg)

        if await find_infrastructure_credential_ids(self.session, [row[0] for row in rows]):
            raise SafeValueError(INFRASTRUCTURE_CREDENTIAL_MESSAGE)

        await self._check_credential_use_permission(credential_ids, previous_credential_ids, project_id)

    async def _validate_credential_binding_recipes(self, workflow_definition: dict[str, Any]) -> None:
        """Reject concrete binding recipes that the node plugin cannot request."""
        for node in workflow_definition.get("nodes", []):
            bindings = (node.get("parameters") or {}).get("credential_bindings") or []
            if not bindings:
                continue
            node_name = node.get("name") or node.get("id") or "unknown"
            plugin = await get_execution_plane_plugin_by_node_type(self.session, node.get("type"))
            if plugin is None:
                msg = f"Node '{node_name}' has credential bindings but no registered Execution Plane plugin."
                raise SafeValueError(msg)
            try:
                recipe_ids = await execution_plane_plugin_credential_recipe_ids(self.session, plugin)
            except ValueError as error:
                msg = f"Node '{node_name}' has an invalid Execution Plane plugin contract: {error}"
                raise SafeValueError(msg) from error
            for binding in bindings:
                recipe_id = binding.get("credential_recipe_id") if isinstance(binding, dict) else None
                if (
                    isinstance(recipe_id, str)
                    and recipe_id
                    and recipe_id not in recipe_ids
                    and not TEMPLATE_PATTERN.search(recipe_id)
                ):
                    msg = f"Node '{node_name}' binds unreachable credential recipe '{recipe_id}'."
                    raise SafeValueError(msg)

    async def _validate_execution_target_references(self, workflow_definition: dict[str, Any]) -> None:
        """Reject Execution Target references that Execution Plane cannot resolve."""
        await validate_execution_targets_for_authoring(workflow_definition)

    async def _check_credential_use_permission(
        self,
        credential_ids: set[str],
        previous_credential_ids: set[str] | None,
        project_id: UUID,
    ) -> None:
        """Check credential:use permission on newly added credentials.

        Args:
            credential_ids: All credential IDs in the current definition.
            previous_credential_ids: Credential IDs from the previous version (None = all new).
            project_id: The project for authorization scoping.

        Raises:
            AuthorizationDeniedError: If the user lacks credential:use on any new credential.

        """
        if self.opa_client is None:
            msg = "Authorization service unavailable; cannot verify credential:use permission"
            raise AuthorizationDeniedError(msg)

        new_credentials = credential_ids - (previous_credential_ids or set())
        if not new_credentials:
            return

        proj_result = await self.session.exec(select(Project.name).where(Project.id == project_id))
        project_name = proj_result.first() or ""

        for cred_id in new_credentials:
            authz_result = await authorize(
                self.session,
                self.opa_client,
                AuthzRequest(
                    user_id=self.user.id,
                    action="use",
                    resource_type="credential",
                    resource_id=cred_id,
                    resource_project=project_name,
                    user_labels=self.user.labels,
                    user_metadata=self.user.authz_metadata,
                ),
            )
            if not authz_result.allowed:
                msg = "Not authorized to use one or more credentials in this workflow"
                raise AuthorizationDeniedError(msg)

    async def _validate_no_secret_url_conflicts(
        self,
        workflow_definition: dict[str, Any],
    ) -> None:
        """Reject HTTP request nodes that have both an explicit URL and a Secret URL credential.

        A Secret URL credential provides the request destination; an explicit
        ``parameters.url`` on the same node creates an ambiguous configuration
        where the credential silently wins and the activity record advertises
        the wrong host.
        """
        suspect: dict[str, str] = {}
        for node in workflow_definition.get("nodes", []):
            if node.get("type") != "http_request":
                continue
            params = node.get("parameters", {})
            if params.get("url") and params.get("credential_id"):
                suspect[params["credential_id"]] = node.get("name") or node.get("id", "unknown")

        if not suspect:
            return

        stmt = (
            select(Credential.id, CredentialType.injectors)
            .join(CredentialType, Credential.credential_type_id == CredentialType.id)  # type: ignore[arg-type]
            .where(Credential.id.in_(list(suspect.keys())))  # type: ignore[attr-defined]
        )
        result = await self.session.exec(stmt)
        for cred_id, injectors in result.all():
            extra_vars = (injectors or {}).get("extra_vars", {})
            if extra_vars.get("auth_type") == AUTH_TYPE_URL:
                node_name = suspect[str(cred_id)]
                msg = (
                    f"Node '{node_name}' has both an explicit URL and a Secret URL credential. "
                    "Remove the URL from node parameters or use a different credential type."
                )
                raise SafeValueError(msg)

    async def _validate_project_workflow_references(
        self,
        workflow_definition: dict[str, Any],
        project_id: UUID,
        workflow_id: UUID,
        *,
        is_import: bool = False,
        previous_definition: dict[str, Any] | None = None,
    ) -> list[ValidationFinding]:
        ref_findings = await validate_workflow_references(
            self.session,
            workflow_definition,
            project_id,
            is_import=is_import,
            user=self.user,
            evaluator=self.opa_client,
            previous_definition=previous_definition,
        )
        subworkflow_findings = await validate_subworkflow_project_references(
            self.session,
            workflow_definition,
            project_id,
            workflow_id=workflow_id,
        )
        return [*ref_findings, *subworkflow_findings]

    async def _can_read_child_workflow_for_verify(
        self,
        workflow_id: UUID,
        project_name: str,
        workflow_labels: Mapping[str, str],
    ) -> bool:
        """Check child read access before contextual Verify inspects its contract."""
        # Fail closed when OPA is unavailable: Verify treats every child as unreadable
        # ("no longer available") rather than inspecting contracts. Save/publish do not
        # pass can_read_target_workflow, so they still validate child contracts without
        # this gate — intentional asymmetry until authorization is available again.
        if self.opa_client is None:
            return False
        result = await authorize(
            self.session,
            self.opa_client,
            AuthzRequest(
                user_id=self.user.id,
                action="read",
                resource_type="workflow",
                resource_id=str(workflow_id),
                resource_project=project_name,
                resource_labels=dict(workflow_labels),
                user_labels=self.user.labels,
                user_metadata=self.user.authz_metadata,
            ),
        )
        return result.allowed

    async def _verify_child_read_callback(
        self,
        workflow_id: UUID,
        project_id: UUID,
        workflow_labels: Mapping[str, str],
        project_name_cache: dict[UUID, str | None],
    ) -> bool:
        """Resolve a project name once, then use the normal workflow read policy."""
        if project_id not in project_name_cache:
            project_result = await self.session.exec(select(Project.name).where(Project.id == project_id))
            project_name_cache[project_id] = project_result.first()
        project_name = project_name_cache[project_id]
        if project_name is None:
            return False
        return await self._can_read_child_workflow_for_verify(workflow_id, project_name, workflow_labels)

    async def validate_workflow_for_builder(
        self,
        workflow_id: UUID,
        workflow_definition: dict[str, Any],
    ) -> ValidationResult:
        """Validate a Builder candidate against definition rules and saved references.

        This read-only check is used by Verify for an existing workflow. Unlike the
        stateless validation endpoint, it can inspect the workflow's project and the
        currently published contracts of its referenced child workflows. It never
        creates or updates a workflow version.
        """
        workflow = await self.get_workflow_by_id(workflow_id)
        system_cof = await get_system_continue_on_failure()
        definition_result = workflow_validator.collect_findings(
            workflow_definition,
            system_continue_on_failure=system_cof,
        )
        reference_findings: list[ValidationFinding] = []
        project_name_cache: dict[UUID, str | None] = {}

        async def can_read_child_for_verify(
            target_id: UUID,
            target_project_id: UUID,
            labels: Mapping[str, str],
        ) -> bool:
            return await self._verify_child_read_callback(
                target_id,
                target_project_id,
                labels,
                project_name_cache,
            )

        if workflow.project_id is not None:
            # Reuse the Update path's baseline (the current persisted version) so
            # only service-account bindings that are new relative to the saved
            # definition require service_account:read; unchanged bindings are
            # preserved, matching create/update/publish/restore semantics. The
            # submitted candidate definition is never used as its own baseline.
            previous_version = await self._get_version_or_none(workflow.id, workflow.current_version)
            previous_definition = previous_version.workflow_definition if previous_version else None
            if _has_safe_external_reference_structure(workflow_definition):
                reference_findings.extend(
                    await validate_workflow_references(
                        self.session,
                        workflow_definition,
                        workflow.project_id,
                        user=self.user,
                        evaluator=self.opa_client,
                        previous_definition=previous_definition,
                    )
                )
            if _has_safe_subworkflow_reference_structure(workflow_definition):
                reference_findings.extend(
                    await validate_subworkflow_project_references(
                        self.session,
                        workflow_definition,
                        workflow.project_id,
                        workflow_id=workflow.id,
                        can_read_target_workflow=can_read_child_for_verify,
                    )
                )
        if _has_safe_subworkflow_reference_structure(workflow_definition):
            reference_findings.extend(validate_self_referencing_subworkflows(workflow_definition, workflow.id))
        return ValidationResult.from_findings([*definition_result.findings, *reference_findings])

    def _is_duplicate_name_error(self, e: IntegrityError) -> bool:
        """Check if IntegrityError is due to duplicate workflow name.

        Args:
            e: The IntegrityError to check

        Returns:
            True if error is due to duplicate workflow name constraint

        """
        error_str = str(e)
        return (
            "ix_workflows_name_project_unique" in error_str
            or "workflows.name" in error_str
            or "duplicate key" in error_str.lower()
        )

    async def _flush_with_duplicate_check(self, workflow_name: str) -> None:
        """Flush pending changes with duplicate name error handling.

        Flushes (but does not commit) so the caller can batch additional
        changes into the same transaction before a single atomic commit.

        Args:
            workflow_name: Name of workflow being created/updated

        Raises:
            WorkflowNameConflictError: If duplicate name constraint violated
            IntegrityError: For other integrity constraint violations

        """
        try:
            await self.session.flush()
        except IntegrityError as e:
            await self.session.rollback()
            if self._is_duplicate_name_error(e):
                raise WorkflowNameConflictError(workflow_name) from e
            raise

    async def create_workflow(  # noqa: PLR0915
        self,
        name: str,
        description: str | None,
        labels: dict[str, Any],
        workflow_definition: dict[str, Any],
        project_id: UUID,
        *,
        is_import: bool = False,
    ) -> tuple[Workflow, WorkflowVersion, ValidationResult]:
        """Create a new V2 workflow with initial version.

        Args:
            name: Workflow name (must be unique)
            description: Optional workflow description
            labels: Optional key-value labels
            workflow_definition: V2 workflow definition as dict (triggers + nodes + edges)
            project_id: Project to assign workflow to
            is_import: When True, missing LLM models and webhook/EDA service
                accounts are cleared with warnings instead of raising errors
                (allows import of workflows from other instances)

        Returns:
            Tuple of (created workflow, initial version, validation result)

        Raises:
            WorkflowNameConflictError: If workflow name already exists

        """
        recorder = get_metrics_recorder()
        component = ComponentLabel.WORKFLOW_ENGINE
        system_cof = await get_system_continue_on_failure()
        workflow_id = uuid4()

        canonicalize_empty_tool_selections(workflow_definition)

        with recorder.time(
            MetricType.WORKFLOW_VALIDATION_DURATION,
            labels={"component": component.value, "operation": "create"},
        ):
            workflow_definition = prepare_workflow_definition_for_persistence(workflow_definition)
            result = workflow_validator.collect_findings(
                workflow_definition,
                system_continue_on_failure=system_cof,
            )

        has_validation_issues = _has_validation_issues(result)
        if has_validation_issues:
            logger.warning(
                "Workflow created with validation issues",
                user_id=str(self.user.id),
                error_count=result.error_count,
                warning_count=result.warning_count,
                findings=[f.message for f in result.findings[:10]],
            )

        from syntara.core.queries.project_queries import assert_project_alive  # noqa: PLC0415

        await assert_project_alive(self.session, project_id)

        project = await self.session.get(Project, project_id)
        if project and project.is_builtin:
            from syntara.authz.exceptions import BuiltinProtectionError  # noqa: PLC0415

            msg = f"Cannot create workflows in built-in project '{project.name}'"
            raise BuiltinProtectionError(msg)

        await self._validate_credential_project_scope(workflow_definition, project_id)
        await self._validate_credential_binding_recipes(workflow_definition)
        await self._validate_no_secret_url_conflicts(workflow_definition)
        reference_findings = await self._validate_project_workflow_references(
            workflow_definition,
            project_id,
            workflow_id,
            is_import=is_import,
        )
        target_findings = (
            await workflow_validator.collect_execution_target_findings(workflow_definition) if result.is_valid else []
        )
        if reference_findings or target_findings:
            result = ValidationResult.from_findings([*result.findings, *target_findings, *reference_findings])
            has_validation_issues = True

        schema_version = workflow_definition.get("schema_version")

        # Create workflow
        workflow = Workflow(
            id=workflow_id,
            name=name,
            description=description,
            labels=labels,
            current_version=1,
            created_by=self.user.id,
            is_enabled=False,
            has_validation_issues=has_validation_issues,
            project_id=project_id,
        )

        # Create initial version
        version = WorkflowVersion(
            id=uuid4(),
            workflow_id=workflow.id,
            version=1,
            schema_version=schema_version,
            workflow_definition=workflow_definition,
            created_by=self.user.id,
            change_description="Initial version",
        )

        self.session.add(workflow)
        self.session.add(version)

        # Flush + sync + commit as a single atomic transaction so that a
        # webhook-path conflict rolls back the workflow too.
        try:
            # Flush workflow + version (validates name uniqueness)
            await self._flush_with_duplicate_check(name)
            await self.session.refresh(workflow)
            await self.session.refresh(version)

            # Sync webhook triggers within the same transaction
            webhook_service = WebhookTriggerService(self.session, self.user)
            await self._sync_all_trigger_types(
                webhook_service,
                workflow.id,
                workflow_definition,
                is_enabled=False,
            )

            # Single atomic commit
            await self.session.commit()
        except Exception as exc:
            self._emit_lifecycle_event(
                workflow_id=workflow.id,
                workflow_name=workflow.name,
                action=WorkflowAction.CREATED,
                project_id=workflow.project_id,
                error_type=type(exc).__name__,
            )
            with _workflow_creation_lock:
                _workflow_creation_counts[1] += 1
                rate = _workflow_creation_counts[0] / _workflow_creation_counts[1]
            recorder.record(
                MetricType.WORKFLOW_CREATION_SUCCESS_RATE,
                rate,
                component=component,
            )
            raise

        # Record success only after the full transaction commits
        with _workflow_creation_lock:
            _workflow_creation_counts[0] += 1
            _workflow_creation_counts[1] += 1
            rate = _workflow_creation_counts[0] / _workflow_creation_counts[1]
        recorder.record(
            MetricType.WORKFLOW_CREATION_SUCCESS_RATE,
            rate,
            component=component,
        )

        self._emit_lifecycle_event(
            workflow_id=workflow.id,
            workflow_name=workflow.name,
            action=WorkflowAction.CREATED,
            version=version.version,
            project_id=workflow.project_id,
            new_version_created=True,
            user_id=self.user.id,
        )

        return workflow, version, result

    async def list_workflows_cursor(
        self,
        limit: int = 20,
        cursor: str | None = None,
        sort: str | None = None,
        query_params_items: Iterable[tuple[str, str]] | None = None,
        *,
        include_total: bool = False,
        allowed_projects: AllowedProjectsResult | None = None,
    ) -> WorkflowListResponse:
        """List workflows with filtering, sorting, and pagination.

        Args:
            limit: Maximum number of workflows to return (default 20)
            cursor: Cursor token for pagination
            sort: Sort parameter (e.g., "name", "-created_at")
            query_params_items: Raw query parameter items from request (for filtering)
            include_total: Whether to include total count in response
            allowed_projects: Optional project scope filter for authorization

        Returns:
            WorkflowListResponse with workflows, pagination metadata, and optional total

        """
        # Use unified list_resources method with overridden methods
        return await self.list_resources(
            model=Workflow,
            response_type=WorkflowListResponse,
            limit=limit,
            cursor=cursor,
            sort=sort or "-created_at",  # Default DESC sort if none provided
            query_params_items=query_params_items,
            include_total=include_total,
            allowed_projects=allowed_projects,
        )

    @staticmethod
    def _references_published_child(
        child_workflow_id: UUID, trigger_node_id: str | None = None
    ) -> "ColumnElement[bool]":
        """Predicate: a workflow's published version references the child via a sub_workflow node.

        Case-insensitive on ``workflow_id`` (via jsonb_array_elements extraction) so a reference
        persisted with a non-canonical UUID is still detected by the Used-By count, delete gate and
        publish gate. When ``trigger_node_id`` is given, only parents invoking that child trigger match.
        """
        # Case-insensitive on workflow_id so a non-canonical (upper/mixed-case) reference the
        # pre-canonicalization lifecycle could persist is still detected. Same jsonb_array_elements
        # extraction as count_published_parents_batch; no GIN index on workflow_definition exists,
        # so no index-accelerated path is lost. Static SQL templates (no string interpolation): every
        # value is a bound parameter, mirroring count_published_parents_batch's construction.
        child_lower = str(child_workflow_id).lower()
        if trigger_node_id is not None:
            exists_clause = text(
                """
                EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(
                        CASE
                            WHEN jsonb_typeof(workflow_versions.workflow_definition->'nodes') = 'array'
                            THEN workflow_versions.workflow_definition->'nodes'
                            ELSE '[]'::jsonb
                        END
                    ) AS node
                    WHERE node->>'type' = 'sub_workflow'
                      AND lower(node->'parameters'->>'workflow_id') = :child_lower
                      AND node->'parameters'->>'trigger_node_id' = :trigger_node_id
                )
                """
            ).bindparams(child_lower=child_lower, trigger_node_id=trigger_node_id)
        else:
            exists_clause = text(
                """
                EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(
                        CASE
                            WHEN jsonb_typeof(workflow_versions.workflow_definition->'nodes') = 'array'
                            THEN workflow_versions.workflow_definition->'nodes'
                            ELSE '[]'::jsonb
                        END
                    ) AS node
                    WHERE node->>'type' = 'sub_workflow'
                      AND lower(node->'parameters'->>'workflow_id') = :child_lower
                )
                """
            ).bindparams(child_lower=child_lower)
        referencing_versions = select(WorkflowVersion.id).where(exists_clause)
        return col(Workflow.published_version_id).in_(referencing_versions)

    @classmethod
    def _references_any_trigger(
        cls, child_workflow_id: UUID, trigger_node_ids: "Sequence[str]"
    ) -> "ColumnElement[bool]":
        """Predicate: a published parent references the child via ANY of the given child triggers.

        An OR of per-trigger containment predicates; a parent referencing several of the triggers
        still matches as a single ``workflows`` row, so counts and id lists are distinct parents.
        """
        return or_(*[cls._references_published_child(child_workflow_id, trigger_id) for trigger_id in trigger_node_ids])

    @staticmethod
    def _subworkflow_trigger_ids(definition: dict[str, Any]) -> set[str]:
        """Collect the node ids of the Subworkflow Trigger nodes declared in a definition."""
        ids: set[str] = set()
        triggers = definition.get("triggers", []) if isinstance(definition, dict) else []
        if isinstance(triggers, list):
            for trigger in triggers:
                if isinstance(trigger, dict) and trigger.get("type") == NodeType.SUBWORKFLOW_TRIGGER:
                    trigger_id = trigger.get("id")
                    if isinstance(trigger_id, str):
                        ids.add(trigger_id)
        return ids

    async def get_referencing_published_parent_ids(
        self, child_workflow_id: UUID, trigger_node_id: str | None = None
    ) -> list[UUID]:
        """Return the ids of every published workflow referencing the child, across all projects.

        Unfiltered by visibility -- intended for internal lifecycle operations (such as publish and
        delete warnings) that must consider all affected published parents. This is not exposed
        through the public API, which returns an RBAC-filtered page instead.
        """
        result = await self.session.exec(
            select(Workflow.id).where(self._references_published_child(child_workflow_id, trigger_node_id))
        )
        return list(result.all())

    async def get_workflow_names_by_ids(self, workflow_ids: Sequence[UUID]) -> list[str]:
        """Return workflow names aligned with the provided workflow IDs."""
        if not workflow_ids:
            return []
        result = await self.session.exec(select(Workflow.id, Workflow.name).where(col(Workflow.id).in_(workflow_ids)))
        names_by_id = dict(result.all())
        return [names_by_id.get(workflow_id, str(workflow_id)) for workflow_id in workflow_ids]

    async def _get_workflow_names_for_audit(
        self,
        workflow_ids: Sequence[UUID],
        *,
        target_workflow_id: UUID,
        operation: str,
    ) -> list[str] | None:
        """Best-effort resolve audit display names; identifier auditing must still proceed on lookup failure."""
        if not workflow_ids:
            return None
        try:
            return await self.get_workflow_names_by_ids(workflow_ids)
        except SQLAlchemyError:
            logger.warning(
                "Could not resolve parent workflow names for audit",
                operation=operation,
                workflow_id=str(target_workflow_id),
                exc_info=True,
            )
            return None

    async def get_referencing_published_parent_ids_for_triggers(
        self, child_workflow_id: UUID, trigger_node_ids: "Sequence[str]"
    ) -> list[UUID]:
        """Return the ids of published parents referencing the child via ANY of the given triggers.

        Unfiltered by visibility -- for internal lifecycle checks (publish/delete gates and audit).
        Parents are distinct: a workflow referencing several of the triggers appears once.
        """
        if not trigger_node_ids:
            return []
        result = await self.session.exec(
            select(Workflow.id).where(self._references_any_trigger(child_workflow_id, trigger_node_ids))
        )
        return list(result.all())

    async def count_referencing_published_parents(
        self, child_workflow_id: UUID, trigger_node_ids: list[str] | None = None
    ) -> int:
        """Count distinct published parents that reference the child (unfiltered by visibility).

        Containment-based match (``_references_published_child``), shared by the single Used-By
        endpoint and the publish/delete lifecycle gates. The batch endpoint
        (``count_published_parents_batch``) counts the same concept with a set-based JSONB expansion
        for efficiency; the two are separate query shapes over one domain rule. A parity test
        (``test_batch_count_matches_single_count_helper``) pins the two paths on the fixtures it
        covers (dedupe, draft exclusion, non-``sub_workflow`` nodes, cross-project, self-reference);
        it reduces, but does not by itself eliminate, the risk of the two SQL expressions drifting.

        Unfiltered by project on purpose: this is dependency discovery for lifecycle-impact
        visibility, a separate concern from invocation eligibility. Same-project is the rule for
        *invoking* a sub-workflow and is enforced at configuration/publish
        (``validators.workflow_subworkflows``) and at runtime
        (``sub_workflow_setup_activity._assert_child_in_parent_project``). This count instead reports
        every persisted published reference to the child regardless of project, so a delete/publish
        warning stays complete even for a reference that same-project validation would reject; it
        does not permit any cross-project invocation.

        When ``trigger_node_ids`` is given, only parents invoking one of those child Subworkflow
        Triggers are counted; otherwise any sub-workflow reference to the child counts.
        """
        predicate = (
            self._references_any_trigger(child_workflow_id, trigger_node_ids)
            if trigger_node_ids
            else self._references_published_child(child_workflow_id)
        )
        return (await self.session.scalar(select(func.count()).select_from(Workflow).where(predicate))) or 0

    async def count_visible_referencing_published_parents(
        self,
        child_workflow_id: UUID,
        *,
        trigger_node_ids: list[str] | None = None,
        allowed_projects: AllowedProjectsResult | None = None,
    ) -> int:
        """Count referencing published parents the caller may view (visibility-filtered).

        Same containment match as ``count_referencing_published_parents``, restricted to the caller's
        allowed projects so it equals the total of the RBAC-filtered ``resources`` page. This is the
        pagination total the Used-By table renders ("1-N of <count>"); the unfiltered
        ``referencing_parent_count`` remains the cross-project lifecycle-impact total. The project
        filter mirrors the one ``list_resources`` applies to the page (see ``core.services.base``).
        """
        predicate = (
            self._references_any_trigger(child_workflow_id, trigger_node_ids)
            if trigger_node_ids
            else self._references_published_child(child_workflow_id)
        )
        return await self._get_total_count(
            [], Workflow, allowed_projects=allowed_projects, extra_predicates=[predicate]
        )

    async def list_published_parents(
        self,
        child_workflow_id: UUID,
        *,
        limit: int = 20,
        cursor: str | None = None,
        sort: str | None = None,
        trigger_node_ids: list[str] | None = None,
        allowed_projects: AllowedProjectsResult | None = None,
    ) -> WorkflowUsedByResponse:
        """List published workflows whose published version references ``child_workflow_id``.

        ``referencing_parent_count`` counts every distinct published parent across all projects, with
        no visibility filter; ``resources`` is the RBAC-filtered, paginated page of parents the
        caller may view. Draft-only references are excluded because the match is against each
        workflow's published version, and a parent is counted once even when it has several
        sub-workflow nodes pointing at the same child.
        """
        references_child = (
            self._references_any_trigger(child_workflow_id, trigger_node_ids)
            if trigger_node_ids
            else self._references_published_child(child_workflow_id)
        )
        referencing_parent_count = await self.count_referencing_published_parents(child_workflow_id, trigger_node_ids)
        visible_parent_count = await self.count_visible_referencing_published_parents(
            child_workflow_id, trigger_node_ids=trigger_node_ids, allowed_projects=allowed_projects
        )

        page = await self.list_resources(
            model=Workflow,
            response_type=WorkflowListResponse,
            limit=limit,
            cursor=cursor,
            sort=sort or "-created_at",
            allowed_projects=allowed_projects,
            extra_predicates=[references_child],
        )
        rows = [WorkflowUsedByRow.model_validate(r.model_dump()) for r in page.resources]
        await self.populate_published_version_numbers(rows)
        await self._populate_published_version_names(rows)
        await self._populate_published_version_timestamps(rows)
        return WorkflowUsedByResponse(
            referencing_parent_count=referencing_parent_count,
            visible_parent_count=visible_parent_count,
            resources=rows,
            next=page.next,
            prev=page.prev,
        )

    async def count_published_parents_batch(
        self,
        workflow_ids: list[UUID],
        *,
        allowed_projects: AllowedProjectsResult | None = None,
    ) -> WorkflowUsedByCountsResponse:
        """Return the Used-By total for each requested workflow the caller may read.

        Each total counts distinct published parents across all projects (dependency discovery,
        unfiltered by project -- see ``count_referencing_published_parents``), matching the Used-By
        badge. Workflows outside the caller's visibility are omitted, so the endpoint cannot be used
        to probe reference counts for workflows the caller cannot see.

        Set-based implementation: one JSONB-expansion (``jsonb_array_elements``) aggregate that
        unnests each published parent's nodes and groups by referenced child id, so N child ids are
        counted in a single pass instead of one containment COUNT per child (which would be N+1).
        The single-workflow path uses a containment match instead; retaining two shapes is a
        current-access-pattern choice rather than a technical necessity -- a common set-based
        expansion could serve both, including optional trigger filtering, and may be worth
        consolidating later. There is no GIN index on ``workflow_versions.workflow_definition``
        today, so neither shape is index-accelerated; the shared domain semantics are guarded by the
        parity test, not by an index.
        """
        if not workflow_ids:
            return WorkflowUsedByCountsResponse(counts=[])

        readable_stmt = select(Workflow.id).where(col(Workflow.id).in_(workflow_ids))
        if allowed_projects is not None and not allowed_projects.all_projects:
            readable_stmt = readable_stmt.where(col(Workflow.project_id).in_(allowed_projects.project_ids))
        readable_ids = list((await self.session.exec(readable_stmt)).all())

        # Single aggregate pass: unnest each published parent's nodes and group by the referenced
        # child id, instead of one COUNT query per requested workflow. Counts distinct parents
        # across all projects (unfiltered), matching the Used-By badge; requested children with no
        # published parents are zero-filled below so every readable id is represented.
        if not readable_ids:
            return WorkflowUsedByCountsResponse(counts=[])
        child_id_strs = [str(workflow_id).lower() for workflow_id in readable_ids]
        aggregate = text(
            """
            SELECT lower(node->'parameters'->>'workflow_id') AS child_id, COUNT(DISTINCT w.id) AS cnt
            FROM workflows w
            JOIN workflow_versions v ON v.id = w.published_version_id
            CROSS JOIN LATERAL jsonb_array_elements(
                CASE
                    WHEN jsonb_typeof(v.workflow_definition->'nodes') = 'array'
                    THEN v.workflow_definition->'nodes'
                    ELSE '[]'::jsonb
                END
            ) AS node
            WHERE node->>'type' = 'sub_workflow'
              AND lower(node->'parameters'->>'workflow_id') IN :child_ids
            GROUP BY lower(node->'parameters'->>'workflow_id')
            """
        ).bindparams(bindparam("child_ids", value=child_id_strs, expanding=True))
        result = await self.session.execute(aggregate)
        counts_by_child: dict[str, int] = {str(child_id): int(cnt) for child_id, cnt in result.all()}
        counts = [
            WorkflowUsedByCount(
                workflow_id=workflow_id,
                referencing_parent_count=counts_by_child.get(str(workflow_id), 0),
            )
            for workflow_id in readable_ids
        ]
        return WorkflowUsedByCountsResponse(counts=counts)

    async def get_publish_context(
        self, version_ids: list[UUID]
    ) -> tuple[set[UUID], dict[UUID, "VersionPublishTimestamps"]]:
        """Query workflow_publish_events for publish status and timestamps."""
        from syntara.workflows.utils.serialization import VersionPublishTimestamps  # noqa: PLC0415

        ever_published: set[UUID] = set()
        timestamps: dict[UUID, VersionPublishTimestamps] = {}
        if not version_ids:
            return ever_published, timestamps
        rows = await self.session.exec(
            select(
                WorkflowPublishEvent.version_id,
                WorkflowPublishEvent.action,
                func.max(WorkflowPublishEvent.created_at),
            )
            .where(WorkflowPublishEvent.version_id.in_(version_ids))  # type: ignore[attr-defined]
            .group_by(WorkflowPublishEvent.version_id, WorkflowPublishEvent.action)  # type: ignore[arg-type]
        )
        for vid, action, ts in rows:
            if vid not in timestamps:
                timestamps[vid] = VersionPublishTimestamps()
            if action == PublishAction.PUBLISHED:
                ever_published.add(vid)
                timestamps[vid].published_at = ts
            elif action == PublishAction.UNPUBLISHED:
                timestamps[vid].unpublished_at = ts
        return ever_published, timestamps

    async def list_workflow_versions_cursor(
        self,
        workflow_id: UUID,
        limit: int = 20,
        cursor: str | None = None,
        sort: str | None = None,
        query_params_items: Iterable[tuple[str, str]] | None = None,
        *,
        include_total: bool = False,
    ) -> "WorkflowVersionListResponse":
        """List workflow versions with cursor-based pagination."""
        from syntara.workflows.models import WorkflowVersionListResponse, WorkflowVersionRead  # noqa: PLC0415
        from syntara.workflows.utils.serialization import (  # noqa: PLC0415
            VersionPublishTimestamps,
            deserialize_workflow_version,
        )

        workflow = await self.get_workflow_by_id(workflow_id)
        published_version_id = workflow.published_version_id

        ever_published_ids: set[UUID] = set()
        publish_ts: dict[UUID, VersionPublishTimestamps] = {}

        async def populate_version_context(versions: list[WorkflowVersion]) -> None:
            nonlocal ever_published_ids
            if not versions:
                return
            version_ids = [v.id for v in versions]
            batch_published, batch_ts = await self.get_publish_context(version_ids)
            ever_published_ids.update(batch_published)
            publish_ts.update(batch_ts)

        def convert_version(version: WorkflowVersion) -> WorkflowVersionRead:
            # created_by is left as a raw id here; BaseService resolves every
            # declared user-reference field after conversion.
            version_dict = deserialize_workflow_version(version, published_version_id, ever_published_ids, publish_ts)
            return WorkflowVersionRead.model_validate(version_dict)

        merged_params = [("workflow_id", str(workflow_id))]
        if query_params_items:
            merged_params.extend((k, v) for k, v in query_params_items if k != "workflow_id")

        return await self.list_resources(
            model=WorkflowVersion,
            response_type=WorkflowVersionListResponse,
            response_type_converter=convert_version,
            post_query_callback=populate_version_context,
            limit=limit,
            cursor=cursor,
            sort=sort or "-created_at",
            query_params_items=merged_params,
            include_total=include_total,
        )

    async def to_version_read(
        self,
        version: "WorkflowVersion",
        published_version_id: UUID | None,
        ever_published: set[UUID],
        publish_ts: dict[UUID, "VersionPublishTimestamps"],
    ) -> "WorkflowVersionRead":
        """Convert a WorkflowVersion to its response model, with user references resolved.

        Single-version responses are built here rather than in the router so no
        endpoint can hand back a version whose created_by is still a raw id.
        """
        from syntara.workflows.models import WorkflowVersionRead  # noqa: PLC0415
        from syntara.workflows.utils.serialization import deserialize_workflow_version  # noqa: PLC0415

        read = WorkflowVersionRead.model_validate(
            deserialize_workflow_version(version, published_version_id, ever_published, publish_ts)
        )
        await self.resolve_user_references([read])
        return read

    async def to_read(self, workflow: Workflow) -> WorkflowRead:
        """Convert a Workflow to its response model, with user references resolved.

        Every single-workflow response is built here so no endpoint can return a
        WorkflowRead whose created_by/updated_by are still raw principal ids.
        """
        read = WorkflowRead.model_validate(workflow, from_attributes=True)
        await self.resolve_user_references([read])
        return read

    async def populate_published_version_numbers(self, workflows: Sequence[WorkflowRead]) -> None:
        """Batch-populate the published version number on a page of workflows (no N+1).

        Shared by the main workflow-list endpoints (``/workflows``, ``/projects/{id}/workflows``) and
        the Used-By table. Only ``published_version_number`` is set here because it is the single
        published-version field on the shared ``WorkflowRead`` contract. The Used-By-only
        ``published_version_name`` and ``published_version_published_at`` are populated separately on
        ``WorkflowUsedByRow`` (see ``_populate_published_version_names`` and
        ``_populate_published_version_timestamps``), so the main list is unchanged.
        """
        version_ids = [w.published_version_id for w in workflows if w.published_version_id is not None]
        if not version_ids:
            return
        rows = await self.session.exec(
            select(WorkflowVersion.id, WorkflowVersion.version).where(
                WorkflowVersion.id.in_(version_ids)  # type: ignore[attr-defined]
            )
        )
        id_to_number = {row[0]: row[1] for row in rows}
        for w in workflows:
            if w.published_version_id is None:
                continue
            number = id_to_number.get(w.published_version_id)
            if number is not None:
                w.published_version_number = number

    async def _populate_published_version_names(self, workflows: list[WorkflowUsedByRow]) -> None:
        """Populate ``published_version_name`` from ``workflow_versions`` (no N+1).

        Scoped to the Used-By table's "Published version" column, where the saved version label is
        the primary text (the publication timestamp is its fallback, see
        ``_populate_published_version_timestamps``). Kept off ``populate_published_version_numbers``
        so the shared main-list path neither selects nor sets a field it does not expose.
        """
        version_ids = [w.published_version_id for w in workflows if w.published_version_id is not None]
        if not version_ids:
            return
        rows = await self.session.exec(
            select(WorkflowVersion.id, WorkflowVersion.name).where(
                WorkflowVersion.id.in_(version_ids)  # type: ignore[attr-defined]
            )
        )
        id_to_name = {row[0]: row[1] for row in rows}
        for w in workflows:
            if w.published_version_id is None:
                continue
            name = id_to_name.get(w.published_version_id)
            if name is not None:
                w.published_version_name = name

    async def _populate_published_version_timestamps(self, workflows: list[WorkflowUsedByRow]) -> None:
        """Populate ``published_version_published_at`` from ``workflow_publish_events`` (no N+1).

        Scoped to the Used-By table, where the publication timestamp is the fallback label when a
        published version has no saved name. Reuses ``get_publish_context`` (one grouped query over
        the page's published version ids); not folded into ``populate_published_version_numbers`` so
        the shared main-list path pays no extra query.
        """
        version_ids = [w.published_version_id for w in workflows if w.published_version_id is not None]
        if not version_ids:
            return
        _, publish_ts = await self.get_publish_context(version_ids)
        for w in workflows:
            if w.published_version_id is None:
                continue
            ts = publish_ts.get(w.published_version_id)
            if ts is not None:
                w.published_version_published_at = ts.published_at

    async def _get_workflow_for_update(self, workflow_id: UUID) -> Workflow:
        """Get a workflow by ID with SELECT FOR UPDATE to prevent concurrent modifications."""
        result = await self.session.exec(
            select(Workflow)
            .filter(
                Workflow.id == workflow_id,  # type: ignore[arg-type]
            )
            .with_for_update()
        )
        workflow = result.one_or_none()

        if not workflow:
            raise WorkflowNotFoundError(workflow_id)

        return workflow

    async def _check_expected_version(self, workflow: Workflow, expected_version: int | None) -> None:
        """Raise WorkflowVersionConflictError if the workflow has advanced past expected_version."""
        if expected_version is None or expected_version >= workflow.current_version:
            return

        username = "unknown"
        created_at = workflow.updated_at or datetime.now(UTC)
        version_name: str | None = None
        expected_version_name: str | None = None
        expected_created_at: datetime | None = None

        # Fetch both current and expected version rows in a single query
        result = await self.session.exec(
            select(WorkflowVersion, User)
            .outerjoin(User, WorkflowVersion.created_by == User.id)  # type: ignore[arg-type]
            .filter(
                WorkflowVersion.workflow_id == workflow.id,  # type: ignore[arg-type]
                WorkflowVersion.version.in_([workflow.current_version, expected_version]),  # type: ignore[attr-defined]
            )
        )
        rows = result.all()

        for version_row, user in rows:
            if version_row.version == workflow.current_version:
                created_at = version_row.created_at or created_at
                version_name = version_row.name
                if user:
                    username = user.username
            elif version_row.version == expected_version:
                expected_version_name = version_row.name
                expected_created_at = version_row.created_at

        raise WorkflowVersionConflictError(
            workflow_id=workflow.id,
            current_version=workflow.current_version,
            expected_version=expected_version,
            created_by_username=username,
            created_at=created_at,
            current_version_name=version_name,
            expected_version_name=expected_version_name,
            expected_created_at=expected_created_at,
        )

    async def _get_webhook_sync_definition(
        self, workflow_id: UUID, workflow: Workflow, fallback_definition: dict[str, Any]
    ) -> dict[str, Any]:
        """Determine the workflow definition to sync to webhook triggers.

        When the workflow is currently published, returns the published version's definition
        rather than the new draft being saved. This preserves live webhook behaviour during
        saves so that in-flight requests are not affected by an unfinished draft.
        """
        if workflow.published_version_id is not None:
            pub_result = await self.session.exec(
                select(WorkflowVersion).filter(
                    WorkflowVersion.id == workflow.published_version_id,  # type: ignore[arg-type]
                )
            )
            published_ver = pub_result.one_or_none()
            if published_ver:
                return published_ver.workflow_definition
            logger.warning(
                "Published version record not found",
                workflow_id=workflow_id,
                published_version_id=workflow.published_version_id,
            )
        return fallback_definition

    async def get_workflow_by_id(self, workflow_id: UUID) -> Workflow:
        """Get a workflow by ID.

        Args:
            workflow_id: Workflow UUID

        Returns:
            Workflow instance

        Raises:
            WorkflowNotFoundError: If workflow not found or deleted

        """
        result = await self.session.exec(
            select(Workflow).filter(
                Workflow.id == workflow_id,  # type: ignore[arg-type]
            )
        )
        workflow = result.one_or_none()

        if not workflow:
            raise WorkflowNotFoundError(workflow_id)

        return workflow

    async def get_workflow_with_version(self, workflow_id: UUID) -> tuple[Workflow, WorkflowVersion]:
        """Get a workflow with its current active version.

        Args:
            workflow_id: Workflow UUID

        Returns:
            Tuple of (workflow, current version)

        Raises:
            WorkflowNotFoundError: If workflow not found or deleted
            WorkflowVersionNotFoundError: If current version not found

        """
        # Get workflow
        workflow = await self.get_workflow_by_id(workflow_id)

        # Get current version
        version_result = await self.session.exec(
            select(WorkflowVersion).filter(
                WorkflowVersion.workflow_id == workflow_id,  # type: ignore[arg-type]
                WorkflowVersion.version == workflow.current_version,  # type: ignore[arg-type]
            )
        )
        current_version = version_result.one_or_none()

        if not current_version:
            raise WorkflowVersionNotFoundError(workflow_id, workflow.current_version)

        return workflow, current_version

    async def get_published_parent_references(
        self,
        child_workflow_id: UUID,
        project_id: UUID,
        allowed_projects: AllowedProjectsResult,
        changed_trigger_ids: set[str],
    ) -> list[WorkflowReferenceRead]:
        """Return visible, published parent steps referencing changed child triggers."""
        if not allowed_projects.all_projects and project_id not in allowed_projects.project_ids:
            return []

        # Pre-filter with the same JSONB reference predicate the Used-By count, delete
        # gate and publish gate use (D8: one predicate family across all parent-impact
        # surfaces) so this surface agrees with them on which published parents count.
        # The helper below remains the authoritative extractor of step_id/step_name
        # and the changed-trigger filter; the predicate only narrows the scanned set.
        reference_predicate = (
            self._references_any_trigger(child_workflow_id, sorted(changed_trigger_ids))
            if changed_trigger_ids
            else self._references_published_child(child_workflow_id)
        )
        result = await self.session.exec(
            select(Workflow, WorkflowVersion)
            .join(WorkflowVersion, col(WorkflowVersion.id) == col(Workflow.published_version_id))
            .where(
                col(Workflow.project_id) == project_id,
                col(Workflow.id) != child_workflow_id,
                col(Workflow.is_enabled).is_(True),
                reference_predicate,
            )
        )
        parent_versions = result.all()
        matching_references: list[tuple[Workflow, WorkflowVersion, str, str | None]] = []

        for parent, parent_version in parent_versions:
            for step_id, step_name in _matching_subworkflow_steps(
                parent_version.workflow_definition, child_workflow_id, changed_trigger_ids
            ):
                matching_references.append((parent, parent_version, step_id, step_name))

        return [
            WorkflowReferenceRead(
                workflow_id=parent.id,
                workflow_name=parent.name,
                workflow_version=parent_version.version,
                step_id=step_id,
                step_name=step_name,
            )
            for parent, parent_version, step_id, step_name in matching_references
        ]

    async def get_workflow_invocation_schema(self, workflow: Workflow) -> WorkflowInvocationSchemaRead:
        """Return trigger schemas from the latest published version."""
        published_version_id = workflow.published_version_id
        if published_version_id is None:
            raise WorkflowNotPublishedError(workflow.id)
        selected_version = await self.session.get(WorkflowVersion, published_version_id)
        if selected_version is None:
            raise WorkflowVersionNotFoundError(workflow.id, published_version_id)

        invocation_triggers: list[WorkflowInvocationTriggerSchema] = []
        trigger_definitions = selected_version.workflow_definition.get("triggers", [])
        if isinstance(trigger_definitions, list):
            for trigger in trigger_definitions:
                if not isinstance(trigger, dict) or trigger.get("type") != NodeType.SUBWORKFLOW_TRIGGER:
                    continue
                trigger_node_id = trigger.get("id")
                if not isinstance(trigger_node_id, str):
                    continue
                parameters = trigger.get("parameters")
                input_schema = parameters.get("input_schema") if isinstance(parameters, dict) else None
                output_schema = parameters.get("output_schema") if isinstance(parameters, dict) else None
                invocation_triggers.append(
                    WorkflowInvocationTriggerSchema(
                        trigger_node_id=trigger_node_id,
                        name=trigger.get("name") if isinstance(trigger.get("name"), str) else None,
                        input_schema=input_schema if isinstance(input_schema, dict) else {},
                        output_schema=output_schema if isinstance(output_schema, dict) else None,
                    )
                )

        return WorkflowInvocationSchemaRead(
            workflow_id=workflow.id,
            published_version_id=selected_version.id,
            published_version=selected_version.version,
            published_version_name=selected_version.name,
            published_version_created_at=selected_version.created_at,
            is_eligible=bool(invocation_triggers),
            triggers=invocation_triggers,
        )

    async def get_version_for_export(
        self,
        workflow_id: UUID,
        version: int,
    ) -> tuple[Workflow, WorkflowVersion]:
        """Get a workflow and specific version for export.

        Args:
            workflow_id: Workflow UUID
            version: Version number to export

        Returns:
            Tuple of (workflow, requested version)

        Raises:
            WorkflowNotFoundError: If workflow not found
            WorkflowVersionNotFoundError: If version not found

        """
        workflow = await self.get_workflow_by_id(workflow_id)
        version_record = await self._get_version_or_none(workflow_id, version)
        if not version_record:
            raise WorkflowVersionNotFoundError(workflow_id, version)
        AuditEventDispatcher.dispatch(
            WorkflowVersionExportedEvent(workflow_id=workflow_id, version=version, workflow_name=workflow.name)
        )
        return workflow, version_record

    async def update_version_metadata(
        self,
        workflow_id: UUID,
        version: int,
        name: str | None = None,
        change_description: str | None = None,
        *,
        fields_set: set[str] | None = None,
    ) -> WorkflowVersion:
        """Update a version's metadata (name, change_description).

        Args:
            workflow_id: Workflow UUID
            version: Version number to update
            name: New version name (or None to clear)
            change_description: New change description (or None to clear)
            fields_set: Fields explicitly present in the request body.
                When provided, only fields in this set are updated —
                this distinguishes "field absent" from "field explicitly null".

        Returns:
            Updated version record

        Raises:
            WorkflowNotFoundError: If workflow not found
            BuiltinWorkflowModifyError: If workflow is builtin
            WorkflowVersionNotFoundError: If version not found

        """
        workflow = await self.get_workflow_by_id(workflow_id)
        if workflow.is_builtin:
            raise BuiltinWorkflowModifyError(workflow.name)

        version_record = await self._get_version_or_none(workflow_id, version)
        if not version_record:
            raise WorkflowVersionNotFoundError(workflow_id, version)

        update_fields = fields_set if fields_set is not None else {"name", "change_description"}
        changed = False
        if "name" in update_fields:
            version_record.name = name
            changed = True
        if "change_description" in update_fields:
            version_record.change_description = change_description
            changed = True

        if not changed:
            return version_record

        version_record.updated_by = self.user.id
        await self.session.commit()
        await self.session.refresh(version_record)
        return version_record

    async def update_workflow_metadata(
        self,
        workflow: Workflow,
        name: str | None = None,
        description: str | None = None,
        labels: dict[str, Any] | None = None,
    ) -> None:
        """Update workflow metadata fields.

        Args:
            workflow: Workflow to update
            name: New name (optional)
            description: New description (optional)
            labels: New labels (optional)

        Raises:
            ValueError: If name is empty string

        Note:
            This method updates the workflow in-place. Caller must commit.

        """
        if name is not None:
            workflow_validator.validate_workflow_name(name)
            workflow.name = name

        if description is not None:
            workflow.description = description

        if labels is not None:
            workflow.labels = labels

        # Always update these fields when any metadata changes
        workflow.updated_at = datetime.now(UTC)
        workflow.updated_by = self.user.id

    async def create_workflow_version(
        self,
        workflow: Workflow,
        workflow_definition: dict[str, Any],
        change_description: str | None,
    ) -> tuple[WorkflowVersion | None, ValidationResult]:
        """Create new V2 workflow version from workflow_definition.

        Validates the definition before creating the version. For restoring
        previously-validated definitions, use ``_create_version_record`` directly.

        Args:
            workflow: Workflow to create version for
            workflow_definition: New V2 workflow definition as dict
            change_description: Description of changes

        Returns:
            Tuple of (new WorkflowVersion if definition changed or None if unchanged, validation result)

        Note:
            This method compares the new definition with the current version.
            If identical, no new version is created (returns None).

        """
        recorder = get_metrics_recorder()
        previous_version = await self._get_version_or_none(workflow.id, workflow.current_version)
        previous_definition = previous_version.workflow_definition if previous_version else None
        system_cof = await get_system_continue_on_failure()

        canonicalize_empty_tool_selections(workflow_definition)

        with recorder.time(
            MetricType.WORKFLOW_VALIDATION_DURATION,
            labels={"component": ComponentLabel.WORKFLOW_ENGINE.value, "operation": "version_update"},
        ):
            workflow_definition = prepare_workflow_definition_for_persistence(workflow_definition, previous_definition)
            result = workflow_validator.collect_findings(
                workflow_definition,
                system_continue_on_failure=system_cof,
            )

        workflow.has_validation_issues = _has_validation_issues(result)
        if workflow.has_validation_issues:
            logger.warning(
                "Workflow version saved with validation issues",
                workflow_id=str(workflow.id),
                user_id=str(self.user.id),
                error_count=result.error_count,
                warning_count=result.warning_count,
                findings=[f.message for f in result.findings[:10]],
            )

        if workflow.project_id is not None:
            previous_definition = None
            previous_cred_ids: set[str] | None = None
            if previous_version and previous_version.workflow_definition:
                previous_definition = previous_version.workflow_definition
                previous_cred_ids = self._extract_credential_ids(previous_definition)
            await self._validate_credential_project_scope(workflow_definition, workflow.project_id, previous_cred_ids)
            await self._validate_credential_binding_recipes(workflow_definition)
            await self._validate_no_secret_url_conflicts(workflow_definition)
            reference_findings = await self._validate_project_workflow_references(
                workflow_definition,
                workflow.project_id,
                workflow.id,
                previous_definition=previous_definition,
            )
            target_findings = (
                await workflow_validator.collect_execution_target_findings(workflow_definition)
                if result.is_valid
                else []
            )
            if reference_findings or target_findings:
                result = ValidationResult.from_findings([*result.findings, *target_findings, *reference_findings])
                workflow.has_validation_issues = True

        version = await self._create_version_record(workflow, workflow_definition, change_description)
        return version, result

    async def update_workflow(
        self,
        workflow_id: UUID,
        name: str | None = None,
        description: str | None = None,
        labels: dict[str, Any] | None = None,
        *,
        project_id: UUID | None = None,
        workflow_definition: dict[str, Any] | None = None,
        change_description: str | None = None,
        expected_version: int | None = None,
    ) -> tuple[Workflow, WorkflowVersion, ValidationResult | None]:
        """Update workflow metadata and/or create new version.

        Args:
            workflow_id: UUID of workflow to update
            name: New name (optional)
            description: New description (optional)
            labels: New labels (optional)
            project_id: Rejected if different from stored value (immutable after creation)
            workflow_definition: New V2 workflow definition as dict (optional, creates version)
            change_description: Description of changes (for version history)
            expected_version: Version the client was editing (optimistic concurrency)

        Returns:
            Tuple of (updated workflow, current version, validation result or None)

        Raises:
            WorkflowNotFoundError: If workflow not found
            WorkflowNameConflictError: If new name conflicts
            WorkflowVersionConflictError: If expected_version is stale
            ValueError: If name is empty

        """
        workflow = await self._get_workflow_for_update(workflow_id)

        assert_project_id_unchanged(workflow.project_id, project_id)

        if workflow.is_builtin:
            raise BuiltinWorkflowModifyError(workflow.name)

        await self._check_expected_version(workflow, expected_version)

        # Update metadata fields
        if any([name is not None, description is not None, labels is not None]):
            await self.update_workflow_metadata(
                workflow,
                name=name,
                description=description,
                labels=labels,
            )

        # Capture old definition for audit change summary
        old_definition: dict[str, Any] | None = None
        if workflow_definition is not None:
            prev_version = await self._get_version_or_none(workflow.id, workflow.current_version)
            if prev_version:
                old_definition = prev_version.workflow_definition

        # Handle workflow_definition - creates new version
        new_version: WorkflowVersion | None = None
        validation_result: ValidationResult | None = None
        if workflow_definition is not None:
            new_version, validation_result = await self.create_workflow_version(
                workflow,
                workflow_definition=workflow_definition,
                change_description=change_description,
            )

        # Flush with name uniqueness check (stays within the same transaction)
        await self._flush_with_duplicate_check(workflow.name)
        await self.session.refresh(workflow)

        if new_version:
            await self.session.refresh(new_version)

        # Get current version for return
        _, current_version = await self.get_workflow_with_version(workflow_id)

        sync_definition = await self._get_webhook_sync_definition(
            workflow_id, workflow, current_version.workflow_definition
        )

        webhook_service = WebhookTriggerService(self.session, self.user)
        await self._sync_all_trigger_types(
            webhook_service,
            workflow.id,
            sync_definition,
            is_enabled=workflow.is_enabled,
        )

        # Single atomic commit (workflow metadata + version + triggers)
        try:
            await self.session.commit()
        except Exception as exc:
            self._emit_lifecycle_event(
                workflow_id=workflow.id,
                workflow_name=workflow.name,
                action=WorkflowAction.UPDATED,
                project_id=workflow.project_id,
                error_type=type(exc).__name__,
            )
            raise

        # Generate change summary for audit log only
        change_summary = generate_change_summary(old_definition, workflow_definition)

        self._emit_lifecycle_event(
            workflow_id=workflow.id,
            workflow_name=workflow.name,
            action=WorkflowAction.UPDATED,
            version=new_version.version if new_version else current_version.version,
            project_id=workflow.project_id,
            new_version_created=new_version is not None,
            change_summary=change_summary,
            user_id=self.user.id,
        )

        return workflow, current_version, validation_result

    async def _check_publish_trigger_removal(
        self, workflow: Workflow, target_version: WorkflowVersion, *, confirm: bool
    ) -> list[UUID]:
        """Return the published parents affected by a Subworkflow Trigger removal in this publish.

        Compares the current published version against the version being published and finds the
        published parents that invoke a removed trigger (distinct across removed triggers, unfiltered
        by visibility). Raises WorkflowPublishTriggerRemovalConfirmationError when such parents exist
        and ``confirm`` is False; otherwise returns them (possibly empty) for auditing.
        """
        if workflow.published_version_id is None or workflow.published_version_id == target_version.id:
            return []
        previously_published = await self.session.get(WorkflowVersion, workflow.published_version_id)
        if previously_published is None:
            return []
        removed_trigger_ids = self._subworkflow_trigger_ids(
            previously_published.workflow_definition
        ) - self._subworkflow_trigger_ids(target_version.workflow_definition)
        if not removed_trigger_ids:
            return []
        affected_parent_ids = await self.get_referencing_published_parent_ids_for_triggers(
            workflow.id, sorted(removed_trigger_ids)
        )
        if affected_parent_ids and not confirm:
            raise WorkflowPublishTriggerRemovalConfirmationError(len(affected_parent_ids), workflow_id=workflow.id)
        return affected_parent_ids

    async def _validate_publish_account_bindings(self, workflow: Workflow, target: WorkflowVersion) -> None:
        """Check bindings newly activated by publishing an already saved version."""
        if workflow.project_id is None or workflow.published_version_id == target.id:
            return
        live_definition = await self._get_webhook_sync_definition(workflow.id, workflow, {})
        await validate_workflow_service_accounts(
            self.session,
            target.workflow_definition,
            workflow.project_id,
            self.user,
            self.opa_client,
            previous_definition=live_definition,
        )

    async def publish_workflow_version(  # noqa: C901, PLR0912, PLR0915
        self,
        workflow_id: UUID,
        version: int,
        name: str | None = None,
        change_description: str | None = None,
        workflow_definition: dict[str, Any] | None = None,
        expected_version: int | None = None,
        *,
        confirm: bool = False,
    ) -> tuple[Workflow, WorkflowVersion, str]:
        """Publish a workflow version via pointer update (no copy).

        Creates a ``WorkflowPublishEvent`` and points
        ``workflow.published_version_id`` at the target version.
        If ``workflow_definition`` is provided (atomic save-and-publish),
        a new version is created first via ``_create_version_record``,
        then published.

        Returns a tuple of (workflow, version, warning). Warning includes
        non-blocking Sub-workflow contract findings. It is also populated when
        the DB commit succeeds but a non-critical post-commit operation fails
        gracefully (e.g. scheduled trigger sync).
        """
        workflow = await self._get_workflow_for_update(workflow_id)

        if workflow.is_builtin:
            raise BuiltinWorkflowModifyError(workflow.name)

        await self._check_expected_version(workflow, expected_version)

        target_version = await self._get_version_or_none(workflow_id, version)
        if not target_version:
            raise WorkflowVersionNotFoundError(workflow_id, version)

        previous_definition: dict[str, Any] | None = target_version.workflow_definition
        if workflow_definition is not None:
            current_version = await self._get_version_or_none(workflow_id, workflow.current_version)
            previous_definition = current_version.workflow_definition if current_version else None
            workflow_definition = prepare_workflow_definition_for_persistence(workflow_definition, previous_definition)
            canonicalize_empty_tool_selections(workflow_definition)
            definition = deepcopy(workflow_definition)
            target_version = await self._create_and_flush_version(
                workflow, target_version, definition, change_description
            )
        else:
            # Publishing a version saved before the empty-SELECTED healing existed:
            # rewrite the broken shape into a new version instead of failing with
            # a misleading schema finding. The non-mutating detector keeps healthy
            # publishes copy-free; the deepcopy protects the stored version, which
            # is an immutable snapshot.
            stored_definition = target_version.workflow_definition
            if isinstance(stored_definition, dict) and has_empty_tool_selection(stored_definition):
                healed_definition = deepcopy(stored_definition)
                canonicalize_empty_tool_selections(healed_definition)
                target_version = await self._create_and_flush_version(
                    workflow,
                    target_version,
                    healed_definition,
                    "Heal empty tool selection strategy",
                )

        definition = target_version.workflow_definition
        system_cof = await get_system_continue_on_failure()
        result = workflow_validator.collect_findings(
            definition,
            system_continue_on_failure=system_cof,
        )
        result = _findings_with_empty_workflow_error(result, definition)

        definition_findings = result.findings
        subworkflow_findings = await validate_subworkflow_project_references(
            self.session, definition, workflow.project_id, workflow_id=workflow.id
        )
        subworkflow_findings = [
            *validate_self_referencing_subworkflows(definition, workflow.id),
            *subworkflow_findings,
        ]
        validation_result = ValidationResult.from_findings([*definition_findings, *subworkflow_findings])
        if _has_blocking_publish_findings(definition_findings, subworkflow_findings):
            raise WorkflowPublishValidationError(validation_result)

        # Confirmation gate: block an unconfirmed publish that would remove a Subworkflow Trigger
        # still invoked by published parents. Reads the current published version (not the request),
        # so it cannot be bypassed with stale client state.
        affected_parent_ids = await self._check_publish_trigger_removal(workflow, target_version, confirm=confirm)

        stale_tool_findings: list[ValidationFinding] = []
        if workflow_definition is not None and workflow.project_id is not None:
            # Inline definition provided (atomic save-and-publish). At this point
            # target_version already points to the newly created version, so its
            # workflow_definition equals workflow_definition — diff-based previous_cred_ids
            # would be empty and skip the check. Pass None to treat all credentials in the
            # new definition as candidates for the credential:use check (safe and correct).
            await self._validate_credential_project_scope(
                workflow_definition, workflow.project_id, previous_credential_ids=None
            )
            await self._validate_credential_binding_recipes(workflow_definition)
            await self._validate_no_secret_url_conflicts(workflow_definition)
            stale_tool_findings = await validate_workflow_references(
                self.session,
                workflow_definition,
                workflow.project_id,
                user=self.user,
                evaluator=self.opa_client,
                previous_definition=previous_definition,
            )

        await self._validate_execution_target_references(definition)

        await self._validate_publish_account_bindings(workflow, target_version)

        if workflow.published_version_id is not None and workflow.published_version_id != target_version.id:
            unpublish_event = WorkflowPublishEvent(
                workflow_id=workflow.id,
                version_id=workflow.published_version_id,
                action=PublishAction.UNPUBLISHED,
                actor_id=self.user.id,
            )
            self.session.add(unpublish_event)

        publish_event = WorkflowPublishEvent(
            workflow_id=workflow.id,
            version_id=target_version.id,
            action=PublishAction.PUBLISHED,
            actor_id=self.user.id,
        )
        self.session.add(publish_event)

        if name is not None:
            target_version.name = name
        if change_description is not None:
            target_version.change_description = change_description

        workflow.published_version_id = target_version.id
        workflow.is_enabled = True
        workflow.updated_at = datetime.now(UTC)
        workflow.updated_by = self.user.id

        await self._flush_with_duplicate_check(workflow.name)

        webhook_service = WebhookTriggerService(self.session, self.user)
        await self._sync_all_trigger_types(
            webhook_service,
            workflow.id,
            target_version.workflow_definition,
            is_enabled=True,
        )

        try:
            await self.session.commit()
        except Exception as exc:
            AuditEventDispatcher.dispatch(
                WorkflowVersionPublishedEvent(
                    workflow_id=workflow.id,
                    version=target_version.version,
                    workflow_name=workflow.name,
                    project_id=workflow.project_id,
                    published_version_id=target_version.id,
                    user_id=self.user.id,
                    error_type=type(exc).__name__,
                )
            )
            raise

        warning: str = ""
        try:
            await self._sync_scheduled_triggers(
                workflow.id,
                target_version.workflow_definition,
            )
        except ScheduledTriggerSyncError as exc:
            logger.warning(
                "Scheduled trigger sync failed during publish",
                workflow_id=str(workflow.id),
                error=str(exc),
            )
            warning = (
                "Scheduled triggers could not be activated because the scheduling service is "
                "temporarily unavailable. They will be activated automatically when the service recovers."
            )

        if stale_tool_findings:
            stale_msg = "; ".join(f.message for f in stale_tool_findings)
            warning = "; ".join(filter(None, [warning, stale_msg]))

        affected_parent_names = await self._get_workflow_names_for_audit(
            affected_parent_ids,
            target_workflow_id=workflow.id,
            operation="publish",
        )
        self._emit_version_published_audit(
            workflow_id=workflow.id,
            version=target_version.version,
            workflow_name=workflow.name,
            project_id=workflow.project_id,
            published_version_id=target_version.id,
            user_id=self.user.id,
            referencing_parent_ids=affected_parent_ids or None,
            referencing_parent_names=affected_parent_names,
        )

        return workflow, target_version, warning

    async def unpublish_workflow(self, workflow_id: UUID) -> Workflow:
        """Unpublish the currently published version."""
        workflow = await self._get_workflow_for_update(workflow_id)

        if workflow.is_builtin:
            raise BuiltinWorkflowModifyError(workflow.name)

        if workflow.published_version_id is None:
            raise WorkflowNotPublishedError(workflow_id)

        published_version = await self.session.get(WorkflowVersion, workflow.published_version_id)
        if not published_version:
            logger.warning(
                "Published version record not found during unpublish",
                workflow_id=str(workflow_id),
                published_version_id=str(workflow.published_version_id),
            )
        version_number = published_version.version if published_version else 0

        unpublish_event = WorkflowPublishEvent(
            workflow_id=workflow.id,
            version_id=workflow.published_version_id,
            action=PublishAction.UNPUBLISHED,
            actor_id=self.user.id,
        )
        self.session.add(unpublish_event)

        workflow.published_version_id = None
        workflow.is_enabled = False
        workflow.updated_at = datetime.now(UTC)
        workflow.updated_by = self.user.id

        webhook_service = WebhookTriggerService(self.session, self.user)
        if published_version:
            await self._sync_all_trigger_types(
                webhook_service,
                workflow.id,
                published_version.workflow_definition,
                is_enabled=False,
            )

        try:
            await self.session.commit()
        except Exception as exc:
            AuditEventDispatcher.dispatch(
                WorkflowVersionUnpublishedEvent(
                    workflow_id=workflow.id,
                    version=version_number,
                    workflow_name=workflow.name,
                    project_id=workflow.project_id,
                    error_type=type(exc).__name__,
                )
            )
            raise

        AuditEventDispatcher.dispatch(
            WorkflowVersionUnpublishedEvent(
                workflow_id=workflow.id,
                version=version_number,
                workflow_name=workflow.name,
                project_id=workflow.project_id,
            )
        )

        self._schedule_trigger_deletion(workflow.id)

        return workflow

    async def restore_workflow_version(
        self,
        workflow_id: UUID,
        version: int,
    ) -> tuple[Workflow, WorkflowVersion]:
        """Restore a previous workflow version as a new draft.

        Copies the target version's workflow_definition into a new draft version,
        which becomes the latest version.

        Design decisions (see hakbailey review on PR #1063):

        - **No trigger sync**: Restore only creates a draft — it does not change
          the published version. Trigger sync resolves to the published version's
          definition (unaffected by restore) or disables triggers when unpublished.
          Syncing here would be a no-op that adds data-loss risk, since
          ``WebhookTriggerService.sync_webhook_triggers`` calls ``session.rollback()``
          on ``IntegrityError``, which could discard the uncommitted restore.

        - **No re-validation**: The restored definition was validated when originally
          saved. Skipping validation ensures old versions remain restorable even if
          validation rules tighten — restore is a data-recovery operation that should
          not be gated on current-time constraints.

        Args:
            workflow_id: UUID of the workflow
            version: Version number to restore

        Returns:
            Tuple of (workflow, restored version)

        Raises:
            WorkflowNotFoundError: If workflow not found
            WorkflowVersionNotFoundError: If target version not found

        """
        workflow = await self._get_workflow_for_update(workflow_id)

        if workflow.is_builtin:
            raise BuiltinWorkflowModifyError(workflow.name)

        target_version = await self._get_version_or_none(workflow_id, version)
        if not target_version:
            raise WorkflowVersionNotFoundError(workflow_id, version)

        # Capture current definition for audit change summary
        current_version_record = await self._get_version_or_none(workflow.id, workflow.current_version)
        old_definition = current_version_record.workflow_definition if current_version_record else None

        date_iso = target_version.created_at.isoformat() if target_version.created_at else None
        source_label = target_version.name or date_iso or f"version {version}"
        new_version = await self._create_version_record(
            workflow,
            workflow_definition=target_version.workflow_definition,
            change_description=f"Restored from {source_label}",
        )

        if not new_version:
            _, current_version = await self.get_workflow_with_version(workflow_id)
            return workflow, current_version

        workflow.updated_at = datetime.now(UTC)
        workflow.updated_by = self.user.id

        try:
            await self.session.commit()
        except Exception as exc:
            AuditEventDispatcher.dispatch(
                WorkflowVersionRestoredEvent(
                    workflow_id=workflow.id,
                    restored_from_version=version,
                    new_version=new_version.version,
                    workflow_name=workflow.name,
                    project_id=workflow.project_id,
                    error_type=type(exc).__name__,
                )
            )
            raise

        await self.session.refresh(workflow)
        await self.session.refresh(new_version)

        # Generate change summary for audit log only
        restore_change_summary = generate_change_summary(old_definition, target_version.workflow_definition)

        # Intentional dual emission: "created" tracks total versions, "restored" tracks rollbacks
        self._emit_lifecycle_event(
            workflow_id=workflow.id,
            workflow_name=workflow.name,
            action=WorkflowAction.RESTORED,
            version=new_version.version,
            project_id=workflow.project_id,
            new_version_created=True,
            change_summary=restore_change_summary,
            user_id=self.user.id,
        )
        AuditEventDispatcher.dispatch(
            WorkflowVersionRestoredEvent(
                workflow_id=workflow.id,
                restored_from_version=version,
                new_version=new_version.version,
                workflow_name=workflow.name,
                project_id=workflow.project_id,
            )
        )
        return workflow, new_version

    async def delete_workflow(self, workflow_id: UUID, *, confirm: bool = False) -> None:
        """Hard-delete a workflow and cascade-delete its versions and executions.

        Versions and executions are cascade-deleted via DB FK (ondelete=CASCADE).

        Args:
            workflow_id: UUID of workflow to delete
            confirm: Allow deletion of a workflow referenced by published parents

        Raises:
            WorkflowNotFoundError: If workflow not found
            BuiltinWorkflowDeleteError: If workflow is a built-in
            WorkflowHasActiveExecutionsError: If workflow has non-terminal executions
            WorkflowReferencedByPublishedParentsError: If referenced by published parents and
                ``confirm`` is False

        """
        actor_id = self._audit_actor_id
        workflow = await self.get_workflow_by_id(workflow_id)

        if workflow.is_builtin:
            raise BuiltinWorkflowDeleteError(workflow.name)

        # Capture identity before the delete+commit below. After session.delete() + commit() the
        # instance is detached, so reading its attributes in the post-commit audit emit can trigger
        # lazy IO outside the async greenlet (MissingGreenlet). Use these locals for the emits.
        wf_id, wf_name, wf_project_id = workflow.id, workflow.name, workflow.project_id

        non_terminal_count = await self.session.scalar(
            select(func.count())
            .select_from(Execution)
            .where(
                Execution.workflow_id == workflow_id,
                col(Execution.status).not_in(TERMINAL_EXECUTION_STATUSES),
            )
        )
        if non_terminal_count:
            raise WorkflowHasActiveExecutionsError(non_terminal_count, workflow_id=workflow_id)

        # The confirmation gate must run BEFORE the Execution Plane cleanup: that call is an
        # asynchronous external side effect that cannot be rolled back with the request, so it
        # must only be requested once the deletion is actually going ahead (past the active-
        # executions gate above and the referencing-published-parents gate here).
        referencing_parent_ids = await self.get_referencing_published_parent_ids(workflow_id)
        referencing_count = len(referencing_parent_ids)
        if referencing_count and not confirm:
            raise WorkflowReferencedByPublishedParentsError(referencing_count, workflow_id=workflow_id)

        await delete_execution_plane_work_items(owner_field="workflow_id", owner_id=workflow_id)

        referencing_parent_names = await self._get_workflow_names_for_audit(
            referencing_parent_ids,
            target_workflow_id=workflow_id,
            operation="deletion",
        )

        # Explicit cleanup retained so trigger deletion is logged individually
        # (delete_triggers_for_workflow logs each removal); DB CASCADE would also
        # remove these rows, but silently.
        webhook_service = WebhookTriggerService(self.session, self.user)
        await webhook_service.delete_triggers_for_workflow(workflow_id)

        # Clean up workflow-scoped records with soft execution references (no FK — CASCADE won't handle these).
        from sqlalchemy import delete as sa_delete  # noqa: PLC0415

        from syntara.approvals.models.approval_request import ApprovalRequest  # noqa: PLC0415
        from syntara.forms.models.form_prompt import FormPrompt  # noqa: PLC0415

        exec_ids_subq = select(Execution.id).where(Execution.workflow_id == workflow_id).scalar_subquery()
        await self.session.exec(sa_delete(ApprovalRequest).where(col(ApprovalRequest.execution_id).in_(exec_ids_subq)))
        await self.session.exec(sa_delete(FormPrompt).where(col(FormPrompt.execution_id).in_(exec_ids_subq)))

        # Break self-referential FK before delete
        # (constraint: is_enabled must be False when published_version_id is NULL)
        workflow.published_version_id = None
        workflow.is_enabled = False
        await self.session.flush()

        # Hard delete — versions and executions cascade via DB FK
        await self.session.delete(workflow)
        try:
            await self.session.commit()
        except Exception as exc:
            self._emit_lifecycle_event(
                workflow_id=wf_id,
                workflow_name=wf_name,
                action=WorkflowAction.DELETED,
                project_id=wf_project_id,
                error_type=type(exc).__name__,
                user_id=actor_id,
            )
            raise

        self._emit_lifecycle_event(
            workflow_id=wf_id,
            workflow_name=wf_name,
            action=WorkflowAction.DELETED,
            project_id=wf_project_id,
            user_id=actor_id,
            referencing_parent_ids=referencing_parent_ids or None,
            referencing_parent_names=referencing_parent_names or None,
        )

        self._schedule_trigger_deletion(workflow_id)
