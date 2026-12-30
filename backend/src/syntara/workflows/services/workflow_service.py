"""Workflow service layer for business logic.

This service encapsulates workflow-related business logic, separating it from
HTTP/API concerns in the FastAPI endpoints.
"""

import asyncio
import threading
from collections.abc import Iterable
from copy import deepcopy
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

import structlog
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, func, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.authz.engine import AllowedProjectsResult, AuthzRequest, authorize, resolve_allowed_projects
from syntara.authz.evaluator import AuthzEvaluator
from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.authz.models import Project
from syntara.authz.models.assignments import RoleAssignment
from syntara.core.database.session import AsyncSessionLocal
from syntara.core.exceptions import SafeValueError, assert_project_id_unchanged
from syntara.core.models import User
from syntara.core.models.group import user_groups
from syntara.core.services import BaseService
from syntara.core.services.extensions import ConvertResourceMixin
from syntara.core.services.secret_service import create_secret_service
from syntara.core.services.user_reference_resolution import UserReferenceResolverMixin
from syntara.credentials.exceptions import CredentialError
from syntara.credentials.lib.auth_types import AUTH_TYPE_URL
from syntara.credentials.lib.kafka_connection import resolve_publish_kafka_login
from syntara.credentials.lib.preseed import MTLS_CLIENT_IDENTITY_TYPE_NAME
from syntara.credentials.models.credential import Credential
from syntara.credentials.models.credential_type import CredentialType
from syntara.eventstreams.adapters.subscribe_parameters import (
    validate_event_subscribe_draft_parameters,
    validate_event_subscribe_parameters,
)
from syntara.eventstreams.audit.subscription_lifecycle import EventSubscriptionLifecycleEvent
from syntara.eventstreams.services.subscription_service import EventSubscriptionService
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
from syntara.integrations.models.integration import Integration, IntegrationType
from syntara.integrations.models.integration_configuration import KafkaConfiguration
from syntara.integrations.services.integration_service import IntegrationService
from syntara.metrics.dependencies import get_metrics_recorder
from syntara.metrics.types import ComponentLabel, MetricType
from syntara.workflow_core.models import TEMPLATE_PATTERN, NodeType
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
    WorkflowDefinitionInvalidError,
    WorkflowHasActiveExecutionsError,
    WorkflowNameConflictError,
    WorkflowNotFoundError,
    WorkflowNotPublishedError,
    WorkflowPublishValidationError,
    WorkflowVersionConflictError,
    WorkflowVersionNotFoundError,
)
from syntara.workflows.models import Workflow, WorkflowListResponse, WorkflowRead, WorkflowVersion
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
from syntara.workflows.services.kafka_binding_authorization import changed_kafka_credentials, kafka_bindings
from syntara.workflows.services.scheduled_trigger_service import ScheduledTriggerService
from syntara.workflows.services.webhook_trigger_service import WEBHOOK_TRIGGER_TYPES, WebhookTriggerService
from syntara.workflows.services.workflow_diff import generate_change_summary
from syntara.workflows.validators import (
    canonicalize_empty_tool_selections,
    get_system_continue_on_failure,
    has_empty_tool_selection,
    validate_workflow_references,
    validate_workflow_service_accounts,
    workflow_validator,
)
from syntara.workflows.validators.kafka_publish import publish_bindings
from syntara.workflows.validators.workflow_definition import collect_event_subscribe_config_findings

if TYPE_CHECKING:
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


# Running counters for workflow creation success rate (FR-010).
_workflow_creation_counts: list[int] = [0, 0]  # [successes, total]

# Thread lock to protect counter from race conditions during concurrent access
_workflow_creation_lock = threading.Lock()


def reset_workflow_creation_counters() -> None:
    """Clear the workflow creation counters (testing helper)."""
    with _workflow_creation_lock:
        _workflow_creation_counts[:] = [0, 0]


def _has_validation_issues(result: ValidationResult) -> bool:
    """Return True when the validation result has errors or warnings."""
    return result.error_count > 0 or result.warning_count > 0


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

    def __init__(
        self,
        session: AsyncSession,
        user: User,
        opa_client: AuthzEvaluator | None = None,
        *,
        is_cert_authenticated: bool = False,
    ) -> None:
        """Initialize WorkflowService with database session and user context.

        Args:
            session: Database session.
            user: The authenticated user (or service principal).
            opa_client: Authorization evaluator used for in-service authz checks.
            is_cert_authenticated: True when the caller authenticated via a service
                certificate. Cert-authenticated principals bypass OPA at the
                dependency layer (ProjectScopeFilter/VisibilityFilter/AuthorizationGuard);
                service-level authz must honor the same bypass to stay consistent.

        """
        super().__init__(session, user, convert_resource_mixin=WorkflowConvertResourceMixin())
        self.opa_client = opa_client
        self.is_cert_authenticated = is_cert_authenticated

    @staticmethod
    def _emit_lifecycle_event(
        *,
        workflow_id: UUID,
        workflow_name: str,
        action: WorkflowAction,
        version: int | None = None,
        project_id: UUID | None = None,
        error_type: str | None = None,
        new_version_created: bool = False,
        change_summary: dict[str, Any] | None = None,
        user_id: UUID | None = None,
    ) -> None:
        AuditEventDispatcher.dispatch(
            WorkflowLifecycleEvent(
                workflow_id=workflow_id,
                workflow_name=workflow_name,
                action=action,
                version=version,
                project_id=project_id,
                error_type=error_type,
            )
        )
        if new_version_created and version is not None:
            AuditEventDispatcher.dispatch(
                WorkflowVersionCreatedEvent(
                    workflow_id=workflow_id,
                    workflow_name=workflow_name,
                    version=version,
                    change_summary=change_summary,
                    user_id=user_id,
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
        current_version: WorkflowVersion | None = None,
    ) -> WorkflowVersion | None:
        """Create a new version record without validation.

        Includes change detection — skips creation if the definition
        matches the current version. Callers are responsible for
        validation.
        """
        if current_version is None:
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
        current_version: WorkflowVersion | None = None,
    ) -> WorkflowVersion:
        """Return the corrected version, reusing the current record when identical."""
        new_version = await self._create_version_record(
            workflow,
            workflow_definition=workflow_definition,
            change_description=change_description,
            current_version=current_version,
        )
        if new_version:
            await self.session.flush()
            return new_version
        if fallback.version == workflow.current_version:
            return fallback
        if current_version is None:
            current_version = await self._get_version_or_none(workflow.id, workflow.current_version)
        if current_version is None:
            raise WorkflowVersionNotFoundError(workflow.id, workflow.current_version)
        return current_version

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
    def _extract_trigger_credential_ids(workflow_definition: dict[str, Any]) -> set[str]:
        """Return the set of credential UUIDs referenced by event-subscribe trigger parameters."""
        cred_ids: set[str] = set()
        for trigger in workflow_definition.get("triggers", []):
            if not isinstance(trigger, dict) or trigger.get("type") != NodeType.EVENT_SUBSCRIBE_TRIGGER:
                continue
            if cred_id := trigger.get("parameters", {}).get("credential_id"):
                cred_ids.add(cred_id)
        return cred_ids

    @staticmethod
    def _extract_credential_ids(workflow_definition: dict[str, Any]) -> set[str]:
        """Return the set of credential UUIDs referenced in workflow nodes and triggers.

        Extracts from:
        - trigger.parameters.credential_id (event-subscribe triggers)
        - node.parameters.credential_id (HTTP request, AAP, etc.)
        - node.parameters.integration_connections[].credential_id (Task Agent)
        - node.parameters.credential_bindings[].credential_ref
        """
        cred_ids: set[str] = WorkflowService._extract_trigger_credential_ids(workflow_definition)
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

    async def validate_event_subscribe_access(self, parameters: dict[str, Any], project_id: UUID) -> None:
        """Authorize unsaved Subscribe references without saving or publishing.

        Every test checks credential use, even when the same credential already
        appears in a saved definition. This grants no execution permission.
        """
        definition = {
            "triggers": [{"id": "preflight", "type": NodeType.EVENT_SUBSCRIBE_TRIGGER, "parameters": parameters}],
            "nodes": [],
        }
        await validate_workflow_references(self.session, definition, project_id)
        await self._validate_credential_project_scope(definition, project_id)

    async def _validate_credential_project_scope(
        self,
        workflow_definition: dict[str, Any],
        project_id: UUID,
        previous_credential_ids: set[str] | None = None,
        *,
        allow_incomplete_subscriptions: bool = False,
        allow_incomplete_publish: bool = False,
        previous_definition: dict[str, Any] | None = None,
    ) -> None:
        """Validate credential references: project scope and credential:use authorization.

        Checks two things:
        1. All referenced credentials exist and belong to the specified project.
        2. The current user has credential:use permission on newly added credentials
           (diff-based: skips credentials already present in the previous version).

        Args:
            workflow_definition: The workflow definition containing node parameters.
            project_id: The project the workflow belongs to.
            allow_incomplete_subscriptions: Permit omitted Subscribe fields on advisory draft saves.
            allow_incomplete_publish: Permit unfinished Publish messages on advisory draft saves.
            previous_definition: Prior definition authorized for these Kafka step bindings.
            previous_credential_ids: Credential IDs from the previous version
                (None for new workflows — all credentials treated as new).

        Raises:
            SafeValueError: If any credential is missing or in the wrong project.
            AuthorizationDeniedError: If the user lacks credential:use on a new credential.

        """
        findings = collect_event_subscribe_config_findings(
            workflow_definition, allow_incomplete=allow_incomplete_subscriptions
        )
        if findings:
            if any(finding.field_path == "parameters.filter.expression" for finding in findings):
                raise WorkflowDefinitionInvalidError(ValidationResult.from_findings(findings))
            raise SafeValueError(findings[0].message)
        if allow_incomplete_publish:
            publish_bindings(workflow_definition, allow_incomplete=True)
        await self._validate_credential_references(
            workflow_definition, project_id, previous_credential_ids, previous_definition=previous_definition
        )

        # Integration binding validation is keyed off event_subscribe triggers, not
        # credentials, so run it unconditionally rather than behind the credential
        # early-return — it would otherwise be silently skipped if a trigger ever
        # carried no credential. It self-guards when no such trigger exists.
        await self._validate_event_subscribe_bindings(
            workflow_definition, allow_incomplete=allow_incomplete_subscriptions
        )
        if allow_incomplete_publish:
            await self._validate_kafka_publish_bindings(workflow_definition, allow_incomplete=True)
        else:
            await self._validate_kafka_publish_bindings(workflow_definition)

    async def _validate_credential_references(
        self,
        workflow_definition: dict[str, Any],
        project_id: UUID,
        previous_credential_ids: set[str] | None = None,
        *,
        previous_definition: dict[str, Any] | None = None,
    ) -> None:
        """Check project scope and authorize changed references without repeating selection checks."""
        credential_ids = self._extract_credential_ids(workflow_definition)

        if credential_ids:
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

            exemptions = (previous_credential_ids or set()) - changed_kafka_credentials(
                workflow_definition, previous_definition
            )
            await self._check_credential_use_permission(credential_ids, exemptions, project_id)

    async def _validate_kafka_publish_bindings(
        self, workflow_definition: dict[str, Any], *, allow_incomplete: bool = False
    ) -> None:
        """Check supplied resource bindings even when draft message fields are unfinished."""
        configs = publish_bindings(workflow_definition, allow_incomplete=allow_incomplete)
        if not configs:
            return
        needs_visibility = any(config.integration_id is not None for config in configs)
        visible_ids = (
            await self._resolve_visible_integration_ids()
            if needs_visibility and not self.is_cert_authenticated
            else None
        )
        integration_service = IntegrationService(self.session, self.user)
        for config in configs:
            integration = None
            if config.integration_id is not None:
                integration_id = UUID(config.integration_id)
                if visible_ids is not None and integration_id not in visible_ids:
                    msg = "One or more selected Integrations are not visible to the current user"
                    raise SafeValueError(msg)
                integration = await self.session.get(Integration, integration_id)
                if (
                    integration is None
                    or not integration.enabled
                    or integration.integration_type != IntegrationType.KAFKA
                    or not isinstance(integration.configuration, KafkaConfiguration)
                ):
                    msg = "One or more Kafka Publish resource references are unavailable"
                    raise SafeValueError(msg)
            if config.credential_id is None:
                continue
            credential_id = UUID(config.credential_id)
            credential = await self.session.get(Credential, credential_id)
            if credential is None or not credential.enabled:
                msg = "One or more Kafka Publish resource references are unavailable"
                raise SafeValueError(msg)
            configuration = integration.configuration if integration is not None else None
            credential_type_name = await integration_service._validate_credential_type(  # noqa: SLF001
                IntegrationType.KAFKA, credential_id, configuration=configuration
            )
            if isinstance(configuration, KafkaConfiguration) and credential_type_name != MTLS_CLIENT_IDENTITY_TYPE_NAME:
                try:
                    await resolve_publish_kafka_login(
                        self.session,
                        create_secret_service(self.session),
                        runtime_credential_id=credential_id,
                        security_protocol=configuration.security_protocol,
                        insecure_skip_tls_verify=configuration.insecure_skip_tls_verify,
                    )
                except CredentialError:
                    msg = (
                        "The selected runtime Kafka credential is unavailable "
                        "or missing fields required by the connection mode"
                    )
                    raise SafeValueError(msg) from None

    async def _validate_event_subscribe_bindings(
        self, workflow_definition: dict[str, Any], *, allow_incomplete: bool = False
    ) -> None:
        """Apply actor-facing Integration visibility and runtime credential compatibility."""
        validate_parameters = (
            validate_event_subscribe_draft_parameters if allow_incomplete else validate_event_subscribe_parameters
        )
        subscribe_triggers = [
            trigger
            for trigger in workflow_definition.get("triggers", [])
            if isinstance(trigger, dict) and trigger.get("type") == NodeType.EVENT_SUBSCRIBE_TRIGGER
        ]
        configs = [validate_parameters(trigger.setdefault("parameters", {})) for trigger in subscribe_triggers]
        if not configs:
            return
        # Cert-authenticated service principals bypass OPA at the dependency layer
        # (ProjectScopeFilter/VisibilityFilter return unrestricted). Honor the same
        # bypass here so a principal that can list every Integration is not denied
        # at bind time. Runtime credential/type compatibility below still applies.
        needs_visibility = any(config.integration_id is not None for config in configs)
        visible_ids = (
            await self._resolve_visible_integration_ids()
            if needs_visibility and not self.is_cert_authenticated
            else None
        )
        integration_service = IntegrationService(self.session, self.user)
        for trigger, config in zip(subscribe_triggers, configs, strict=True):
            # Persist cleared fields as null while preserving non-empty source.
            if "filter" in trigger["parameters"] and config.filter is None:
                trigger["parameters"]["filter"] = None
            if (
                config.integration_id is not None
                and visible_ids is not None
                and config.integration_id not in visible_ids
            ):
                msg = "One or more selected Integrations are not visible to the current user"
                raise SafeValueError(msg)
            integration = await self.session.get(Integration, config.integration_id) if config.integration_id else None
            credential = await self.session.get(Credential, config.credential_id) if config.credential_id else None
            if (config.integration_id and (integration is None or not integration.enabled)) or (
                config.credential_id and (credential is None or not credential.enabled)
            ):
                msg = "One or more Event Subscribe resource references are unavailable"
                raise SafeValueError(msg)
            if integration is None:
                if config.credential_id is not None:
                    # Kafka is the supported runtime even before a draft selects its Integration.
                    await integration_service._validate_credential_type(  # noqa: SLF001 -- reuse Integration compatibility rules
                        IntegrationType.KAFKA, config.credential_id
                    )
                continue
            try:
                validate_parameters(
                    config.model_dump(mode="json", exclude_none=True), integration_type=integration.integration_type
                )
            except ValueError as exc:
                msg = "Event Subscribe transport does not match the selected Integration type"
                raise SafeValueError(msg) from exc
            if config.credential_id is not None:
                await integration_service._validate_credential_type(  # noqa: SLF001 -- reuse Integration compatibility rules
                    integration.integration_type, config.credential_id, configuration=integration.configuration
                )

    async def _resolve_visible_integration_ids(self) -> list[UUID] | None:
        """Resolve the Integration IDs visible to the current user (None = unrestricted)."""
        if self.opa_client is None:
            msg = "Authorization service unavailable; cannot verify Integration access"
            raise AuthorizationDeniedError(msg)
        read_scope = await resolve_allowed_projects(
            self.session,
            self.opa_client,
            self.user.id,
            "integration",
            "read",
            self.user.labels,
            self.user.authz_metadata,
        )
        if not read_scope.all_projects and not read_scope.project_ids:
            msg = "Not authorized to read Integrations"
            raise AuthorizationDeniedError(msg)
        all_scope = await resolve_allowed_projects(
            self.session,
            self.opa_client,
            self.user.id,
            "integration",
            "read-all",
            self.user.labels,
            self.user.authz_metadata,
        )
        if all_scope.all_projects:
            visible_scope = all_scope
        elif read_scope.all_projects:
            direct = select(RoleAssignment.project_id).where(
                RoleAssignment.principal_id == self.user.id,
                col(RoleAssignment.project_id).is_not(None),
            )
            groups = (
                select(RoleAssignment.project_id)
                .join(
                    user_groups,
                    user_groups.c.group_id == RoleAssignment.group_id,
                )
                .where(user_groups.c.user_id == self.user.id, col(RoleAssignment.project_id).is_not(None))
            )
            result = await self.session.execute(direct.union(groups))
            visible_scope = AllowedProjectsResult(all_projects=False, project_ids=list(result.scalars().all()))
        else:
            visible_scope = read_scope
        return await IntegrationService.resolve_visible_integration_ids(self.session, visible_scope)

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
        # Cert-authenticated service principals bypass OPA at the dependency layer;
        # honor the same bypass here for consistency with the integration checks.
        if self.is_cert_authenticated:
            return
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

        await self._validate_credential_project_scope(
            workflow_definition, project_id, allow_incomplete_subscriptions=True, allow_incomplete_publish=True
        )
        await self._validate_credential_binding_recipes(workflow_definition)
        await self._validate_no_secret_url_conflicts(workflow_definition)
        target_findings = (
            await workflow_validator.collect_execution_target_findings(workflow_definition) if result.is_valid else []
        )
        ref_findings = await validate_workflow_references(
            self.session,
            workflow_definition,
            project_id,
            is_import=is_import,
            allow_incomplete_subscriptions=True,
            user=self.user,
            evaluator=self.opa_client,
        )
        if ref_findings or target_findings:
            result = ValidationResult.from_findings([*result.findings, *target_findings, *ref_findings])
            has_validation_issues = True

        schema_version = workflow_definition.get("schema_version")
        workflow_dict = workflow_definition

        # Create workflow
        workflow = Workflow(
            id=uuid4(),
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
            workflow_definition=workflow_dict,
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
                workflow_dict,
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

    async def populate_published_version_numbers(self, workflows: list[WorkflowRead]) -> None:
        """Batch-populate published_version_number on WorkflowRead objects."""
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
            if w.published_version_id is not None:
                w.published_version_number = id_to_number.get(w.published_version_id)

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
            await self._validate_credential_project_scope(
                workflow_definition,
                workflow.project_id,
                previous_cred_ids,
                allow_incomplete_subscriptions=True,
                allow_incomplete_publish=True,
                previous_definition=previous_definition,
            )
            await self._validate_credential_binding_recipes(workflow_definition)
            await self._validate_no_secret_url_conflicts(workflow_definition)
            target_findings = (
                await workflow_validator.collect_execution_target_findings(workflow_definition)
                if result.is_valid
                else []
            )
            ref_findings = await validate_workflow_references(
                self.session,
                workflow_definition,
                workflow.project_id,
                allow_incomplete_subscriptions=True,
                user=self.user,
                evaluator=self.opa_client,
                previous_definition=previous_definition,
            )
            if ref_findings or target_findings:
                result = ValidationResult.from_findings([*result.findings, *target_findings, *ref_findings])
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

    async def _validate_publication_access(
        self,
        workflow: Workflow,
        definition: dict[str, Any],
        *,
        saved_version: bool,
        previous_draft_definition: dict[str, Any] | None,
    ) -> list[ValidationFinding]:
        """Keep saved activation authorization separate from inline selection validation."""
        bindings = kafka_bindings(definition)
        if workflow.project_id is None or (saved_version and not bindings):
            return []
        previous = (
            (
                await self.session.exec(
                    select(WorkflowVersion)
                    .join(WorkflowPublishEvent, col(WorkflowPublishEvent.version_id) == WorkflowVersion.id)
                    .where(
                        WorkflowPublishEvent.workflow_id == workflow.id,
                        WorkflowPublishEvent.action == PublishAction.PUBLISHED,
                    )
                    .order_by(col(WorkflowPublishEvent.created_at).desc(), col(WorkflowPublishEvent.id).desc())
                    .limit(1)
                )
            ).first()
            if bindings
            else None
        )
        previous_published_definition = previous.workflow_definition if previous is not None else None
        if saved_version:
            # Availability remains enforced during subscription projection. An
            # unchanged saved binding does not require renewed Integration visibility.
            await self._validate_credential_references(
                definition,
                workflow.project_id,
                self._extract_credential_ids(definition),
                previous_definition=previous_published_definition,
            )
            return []
        await self._validate_credential_project_scope(
            definition,
            workflow.project_id,
            {binding[-1] for binding in kafka_bindings(previous_published_definition or {})},
            previous_definition=previous_published_definition,
        )
        await self._validate_credential_binding_recipes(definition)
        await self._validate_no_secret_url_conflicts(definition)
        return await validate_workflow_references(
            self.session,
            definition,
            workflow.project_id,
            allow_incomplete_subscriptions=True,
            user=self.user,
            evaluator=self.opa_client,
            previous_definition=previous_draft_definition,
        )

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

    async def publish_workflow_version(  # noqa: C901, PLR0915
        self,
        workflow_id: UUID,
        version: int,
        name: str | None = None,
        change_description: str | None = None,
        workflow_definition: dict[str, Any] | None = None,
        expected_version: int | None = None,
    ) -> tuple[Workflow, WorkflowVersion, str]:
        """Publish a workflow version via pointer update (no copy).

        Creates a ``WorkflowPublishEvent`` and points
        ``workflow.published_version_id`` at the target version.
        If ``workflow_definition`` is provided (atomic save-and-publish),
        a new version is created first via ``_create_version_record``,
        then published.

        Returns a tuple of (workflow, version, warning). Warning is
        populated when the DB commit succeeds but a non-critical post-commit
        operation fails gracefully (e.g. scheduled trigger sync).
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
            target_version = await self._create_and_flush_version(
                workflow,
                target_version,
                workflow_definition,
                change_description,
                current_version=current_version,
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
        if (result.error_count + result.warning_count) > 0:
            raise WorkflowPublishValidationError(result)

        stale_tool_findings = await self._validate_publication_access(
            workflow,
            definition,
            saved_version=workflow_definition is None,
            previous_draft_definition=previous_definition,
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

        # Project Kafka event-subscription desired state atomically with the published
        # version. No broker/Temporal I/O happens here; workers reconcile from the DB.
        subscription_service = EventSubscriptionService(self.session, self.user)
        subscription_changeset = await subscription_service.sync_from_published_definition(
            workflow,
            target_version,
            enabled=True,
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
            AuditEventDispatcher.dispatch(
                EventSubscriptionLifecycleEvent(
                    workflow_id=workflow.id,
                    action="published",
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

        AuditEventDispatcher.dispatch(
            WorkflowVersionPublishedEvent(
                workflow_id=workflow.id,
                version=target_version.version,
                workflow_name=workflow.name,
                project_id=workflow.project_id,
                published_version_id=target_version.id,
                user_id=self.user.id,
            )
        )

        # Optional post-commit lifecycle hint; DB reconciliation is authoritative if lost.
        AuditEventDispatcher.dispatch(
            EventSubscriptionLifecycleEvent(
                workflow_id=workflow.id,
                action="published",
                created_count=len(subscription_changeset.created),
                updated_count=len(subscription_changeset.updated),
                retired_count=len(subscription_changeset.retired),
                disabled_count=len(subscription_changeset.disabled),
            )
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

        # Disable desired consumption while retaining subscription/source identity and
        # progress for a later republish. Keyed by workflow, so it runs even if the
        # published version record is missing.
        subscription_service = EventSubscriptionService(self.session, self.user)
        subscription_changeset = await subscription_service.sync_from_published_definition(
            workflow,
            published_version,
            enabled=False,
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
            AuditEventDispatcher.dispatch(
                EventSubscriptionLifecycleEvent(
                    workflow_id=workflow.id,
                    action="unpublished",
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

        # Optional post-commit lifecycle hint; DB reconciliation is authoritative if lost.
        AuditEventDispatcher.dispatch(
            EventSubscriptionLifecycleEvent(
                workflow_id=workflow.id,
                action="unpublished",
                disabled_count=len(subscription_changeset.disabled),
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

    async def delete_workflow(self, workflow_id: UUID) -> None:
        """Hard-delete a workflow and cascade-delete its versions and executions.

        Versions and executions are cascade-deleted via DB FK (ondelete=CASCADE).

        Args:
            workflow_id: UUID of workflow to delete

        Raises:
            WorkflowNotFoundError: If workflow not found
            BuiltinWorkflowDeleteError: If workflow is a built-in
            WorkflowHasActiveExecutionsError: If workflow has non-terminal executions

        """
        workflow = await self.get_workflow_by_id(workflow_id)

        if workflow.is_builtin:
            raise BuiltinWorkflowDeleteError(workflow.name)

        # Accepted Kafka handoffs use this same lifecycle lock when saving their
        # Execution. Count only after taking it, so a concurrent save cannot slip
        # between the active-execution check and deletion.
        await self.session.exec(select(Workflow.id).where(Workflow.id == workflow_id).with_for_update())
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

        # Serialize against admission and release only closed sources with no
        # retained evidence or recovery dependencies. RESTRICT remains the backstop.
        subscription_service = EventSubscriptionService(self.session, self.user)
        await subscription_service.assert_workflow_not_bound(workflow_id, workflow.name)

        await delete_execution_plane_work_items(owner_field="workflow_id", owner_id=workflow_id)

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
                workflow_id=workflow.id,
                workflow_name=workflow.name,
                action=WorkflowAction.DELETED,
                project_id=workflow.project_id,
                error_type=type(exc).__name__,
            )
            raise

        self._emit_lifecycle_event(
            workflow_id=workflow.id,
            workflow_name=workflow.name,
            action=WorkflowAction.DELETED,
            project_id=workflow.project_id,
        )

        self._schedule_trigger_deletion(workflow_id)
