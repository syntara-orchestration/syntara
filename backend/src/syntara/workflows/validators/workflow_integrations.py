"""Validate external references (integrations, LLM models, tools) in workflow definitions."""

from collections.abc import Callable, Iterable
from typing import Any
from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.engine import AuthzRequest, authorize
from syntara.authz.evaluator import AuthzEvaluator
from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.authz.models.project import Project
from syntara.core.exceptions import SafeValueError
from syntara.core.models import User
from syntara.eventstreams.adapters.subscribe_parameters import (
    validate_event_subscribe_draft_parameters,
    validate_event_subscribe_parameters,
)
from syntara.integrations.models.integration import (
    Integration,
    IntegrationProjectAssignment,
    IntegrationScope,
    IntegrationType,
)
from syntara.integrations.models.llm_model import LLMModel
from syntara.service_accounts.models.service_account import ServiceAccount, available_for_project
from syntara.tool_manager.models.tool import Tool
from syntara.workflow_core.models import NodeType, iter_workflow_triggers
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationFinding, ValidationSeverity
from syntara.workflows.validators.form_prompt_responders import collect_form_prompt_responder_findings

_AAP_NODE_TYPES: frozenset[str] = frozenset({NodeType.AAP_JOB_TEMPLATE, NodeType.AAP_WORKFLOW_JOB_TEMPLATE})
_WEBHOOK_STYLE_TRIGGER_TYPES: frozenset[str] = frozenset({NodeType.WEBHOOK_TRIGGER, NodeType.EDA_TRIGGER})


def _is_valid_uuid(value: str | None) -> bool:
    if not value:
        return False
    try:
        UUID(value)
    except ValueError:
        return False
    return True


def _extract_ids_from_nodes(
    workflow_definition: dict[str, Any],
    extractor: Callable[[dict[str, Any]], Iterable[str]],
) -> set[str]:
    """Extract valid UUIDs from node parameters using the given extractor function."""
    ids: set[str] = set()
    for node in [
        *workflow_definition.get("nodes", []),
        *(
            t
            for t in workflow_definition.get("triggers", [])
            if isinstance(t, dict) and t.get("type") == NodeType.EVENT_SUBSCRIBE_TRIGGER
        ),
    ]:
        params = node.get("parameters", {})
        for val in extractor(params):
            if _is_valid_uuid(val):
                ids.add(val)
    return ids


def _integration_id_values(params: dict[str, Any]) -> Iterable[str]:
    """Yield integration IDs from direct integration_id and integration_connections."""
    if direct_id := params.get("integration_id"):
        yield direct_id
    for conn in params.get("integration_connections") or []:
        if conn_id := conn.get("integration_id"):
            yield conn_id


def _extract_integration_ids(workflow_definition: dict[str, Any]) -> set[str]:
    """Return integration UUIDs from node parameters. Skips template expressions."""
    return _extract_ids_from_nodes(workflow_definition, _integration_id_values)


def _extract_llm_model_ids(workflow_definition: dict[str, Any]) -> set[str]:
    """Return LLM model UUIDs from node parameters. Skips template expressions."""
    return _extract_ids_from_nodes(workflow_definition, lambda p: filter(None, [p.get("llm_model_id")]))


def _tool_selection_values(params: dict[str, Any]) -> Iterable[str]:
    """Yield tool IDs when tool_selection_strategy is SELECTED."""
    if params.get("tool_selection_strategy") != "SELECTED":
        return
    yield from params.get("tool_selections") or []


def _extract_tool_ids(workflow_definition: dict[str, Any]) -> set[str]:
    """Return tool UUIDs from nodes with SELECTED strategy. Skips template expressions."""
    return _extract_ids_from_nodes(workflow_definition, _tool_selection_values)


def _collect_expected_integration_types(workflow_definition: dict[str, Any]) -> dict[UUID, str]:
    """Build a map of integration UUID -> expected IntegrationType from node definitions."""
    ids_to_check: dict[UUID, str] = {}
    for node in workflow_definition.get("nodes", []):
        node_type = node.get("type", "")
        params = node.get("parameters", {})

        if node_type in _AAP_NODE_TYPES and _is_valid_uuid(direct_id := params.get("integration_id")):
            ids_to_check[UUID(direct_id)] = IntegrationType.ANSIBLE_AUTOMATION_PLATFORM

        if node_type == NodeType.KAFKA_PUBLISH and _is_valid_uuid(direct_id := params.get("integration_id")):
            ids_to_check[UUID(direct_id)] = IntegrationType.KAFKA

        if node_type == NodeType.AGENTIC:
            for conn in params.get("integration_connections") or []:
                if _is_valid_uuid(conn_id := conn.get("integration_id")):
                    ids_to_check[UUID(conn_id)] = IntegrationType.MCP_SERVER
    return ids_to_check


async def _validate_integration_types(
    session: AsyncSession,
    workflow_definition: dict[str, Any],
) -> None:
    """Validate that referenced integrations match the expected type for each node."""
    ids_to_check = _collect_expected_integration_types(workflow_definition)
    if ids_to_check:
        result = await session.execute(
            select(Integration.id, Integration.integration_type, Integration.name).where(
                col(Integration.id).in_(ids_to_check.keys())
            )
        )
        for row in result.all():
            expected = ids_to_check.get(row.id)
            if expected and row.integration_type != expected:
                msg = (
                    f"Integration '{row.name}' is type '{row.integration_type}', "
                    f"but this node requires type '{expected}'"
                )
                raise SafeValueError(msg)

    model_ids = _extract_llm_model_ids(workflow_definition)
    if model_ids:
        parsed = [UUID(mid) for mid in model_ids]
        result = await session.execute(
            select(LLMModel.id, Integration.integration_type, Integration.name)
            .join(Integration, col(LLMModel.integration_id) == col(Integration.id))
            .where(col(LLMModel.id).in_(parsed))
        )
        for row in result.all():
            if row.integration_type != IntegrationType.LLM_PROVIDER:
                msg = (
                    f"Model's integration '{row.name}' is type '{row.integration_type}', "
                    f"but llm_model_id requires type 'llm_provider'"
                )
                raise SafeValueError(msg)


async def _validate_llm_model_references(
    session: AsyncSession,
    workflow_definition: dict[str, Any],
    *,
    allow_cleanup: bool = False,
) -> tuple[set[UUID], list[ValidationFinding]]:
    """Validate LLM model references in a workflow definition.

    When allow_cleanup is False (default, used for save/publish), missing or
    disabled models raise SafeValueError.

    When allow_cleanup is True (used for import), unavailable models are cleared
    from node parameters in-place and returned as warning findings.

    Returns (parent_integration_ids_of_valid_models, warning_findings).
    """
    model_ids = _extract_llm_model_ids(workflow_definition)
    if not model_ids:
        return set(), []
    parsed = [UUID(mid) for mid in model_ids]
    result = await session.execute(
        select(LLMModel.id, LLMModel.integration_id, LLMModel.enabled, LLMModel.name).where(
            col(LLMModel.id).in_(parsed)
        )
    )
    rows = result.all()
    found_ids = {row.id for row in rows}
    missing = {UUID(mid) for mid in model_ids} - found_ids

    if not allow_cleanup:
        if missing:
            msg = "The previously selected LLM model is no longer available"
            raise SafeValueError(msg)
        for row in rows:
            if not row.enabled:
                msg = f"LLM model '{row.name}' is disabled"
                raise SafeValueError(msg)
        return {row.integration_id for row in rows}, []

    available = {str(row.id) for row in rows if row.enabled}
    unavailable_ids = model_ids - available
    if not unavailable_ids:
        return {row.integration_id for row in rows}, []

    findings: list[ValidationFinding] = []
    for node in workflow_definition.get("nodes", []):
        params = node.get("parameters", {})
        mid = params.get("llm_model_id")
        if mid and mid in unavailable_ids:
            params.pop("llm_model_id", None)
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.warning,
                    category=ValidationCategory.invalid_reference,
                    message="The previously selected LLM model is no longer available and was removed",
                    node_id=node.get("id"),
                )
            )

    remaining_integration_ids = {row.integration_id for row in rows if str(row.id) in available}
    return remaining_integration_ids, findings


async def _validate_integration_scope(
    session: AsyncSession,
    workflow_definition: dict[str, Any],
    project_id: UUID,
    extra_integration_ids: set[UUID],
) -> None:
    """Validate that all referenced integrations exist, are enabled, and are accessible in the project."""
    integration_ids = {UUID(iid) for iid in _extract_integration_ids(workflow_definition)}
    integration_ids |= extra_integration_ids

    if not integration_ids:
        return

    result = await session.execute(
        select(Integration.id, Integration.scope, Integration.enabled, Integration.name).where(
            col(Integration.id).in_(integration_ids)
        )
    )
    rows = result.all()
    found = {row.id: row.scope for row in rows}

    missing = integration_ids - set(found.keys())
    if missing:
        msg = "One or more selected integrations are no longer available"
        raise SafeValueError(msg)

    project_scoped = {iid for iid, scope in found.items() if scope == IntegrationScope.PROJECT}
    if project_scoped:
        assigned = await session.execute(
            select(IntegrationProjectAssignment.integration_id).where(
                col(IntegrationProjectAssignment.integration_id).in_(project_scoped),
                IntegrationProjectAssignment.project_id == project_id,
            )
        )
        assigned_ids = set(assigned.scalars().all())
        if project_scoped - assigned_ids:
            msg = "One or more selected integrations are not accessible in this project"
            raise SafeValueError(msg)

    for row in rows:
        if not row.enabled:
            msg = f"Integration '{row.name}' is disabled"
            raise SafeValueError(msg)


async def _clean_unavailable_tool_selections(
    session: AsyncSession,
    workflow_definition: dict[str, Any],
) -> list[ValidationFinding]:
    """Remove unavailable (deleted or disabled) tool IDs from tool_selections in-place.

    If all selected tools are unavailable, switches tool_selection_strategy to NONE.
    Returns warning findings with node_id for each affected node.
    """
    tool_ids = _extract_tool_ids(workflow_definition)
    if not tool_ids:
        return []
    parsed = [UUID(tid) for tid in tool_ids]
    result = await session.execute(
        select(Tool.id).where(col(Tool.id).in_(parsed), col(Tool.enabled) == True)  # noqa: E712
    )
    available_ids = {str(tid) for tid in result.scalars().all()}
    unavailable_ids = tool_ids - available_ids
    if not unavailable_ids:
        return []

    findings: list[ValidationFinding] = []
    for node in workflow_definition.get("nodes", []):
        params = node.get("parameters", {})
        if params.get("tool_selection_strategy") != "SELECTED":
            continue
        selections = params.get("tool_selections") or []
        removed_count = sum(1 for tid in selections if tid in unavailable_ids)
        if not removed_count:
            continue
        cleaned = [tid for tid in selections if tid not in unavailable_ids]
        if cleaned:
            params["tool_selections"] = cleaned
        else:
            params["tool_selection_strategy"] = "NONE"
            del params["tool_selections"]
        findings.append(
            ValidationFinding(
                severity=ValidationSeverity.warning,
                category=ValidationCategory.invalid_reference,
                message=f"{removed_count} previously selected tool(s) are no longer available and were removed",
                node_id=node.get("id"),
            )
        )

    return findings


def _trigger_account_bindings(definition: dict[str, Any]) -> set[tuple[str, str, UUID]]:
    bindings: set[tuple[str, str, UUID]] = set()
    for trigger in iter_workflow_triggers(definition):
        if trigger.get("type") in _WEBHOOK_STYLE_TRIGGER_TYPES:
            # Malformed shapes are reported as schema violations by the definition
            # validator; this pass must not turn them into a server error.
            params = trigger.get("parameters")
            if not isinstance(params, dict):
                continue
            raw_ids = params.get("authorized_service_account_ids")
            if not isinstance(raw_ids, list):
                continue
            for raw in raw_ids:
                if _is_valid_uuid(str(raw)):
                    bindings.add((trigger["type"], str(trigger.get("id")), UUID(str(raw))))
    return bindings


async def _eligible_new_accounts(
    session: AsyncSession, account_ids: set[UUID], project_id: UUID, user: User | None, evaluator: AuthzEvaluator | None
) -> set[UUID]:
    if not account_ids:
        return set()
    accounts = await session.exec(
        select(ServiceAccount, Project.name)
        .outerjoin(Project, col(Project.id) == col(ServiceAccount.project_id))
        .where(col(ServiceAccount.id).in_(account_ids), available_for_project(project_id))
    )
    readable = set()
    for account, project_name in accounts.all():
        # Newly binding a service account as a trigger caller grants its
        # credential holder invocation access, so every binding (project-owned
        # or global) requires service_account:read on the account.
        if user is None or evaluator is None:
            msg = "Cannot verify service account read permission"
            raise AuthorizationDeniedError(msg)
        decision = await authorize(
            session,
            evaluator,
            AuthzRequest(
                user_id=user.id,
                user_labels=user.labels,
                user_metadata=user.authz_metadata,
                resource_type="service_account",
                action="read",
                resource_id=str(account.id),
                resource_labels=account.labels,
                resource_project=project_name or "",
            ),
        )
        if decision.allowed:
            readable.add(account.id)
    return readable


def _sanitize_webhook_service_accounts(
    workflow_definition: dict[str, Any], readable_ids: set[UUID]
) -> list[ValidationFinding]:
    """Remove unavailable or unreadable bindings and report the affected triggers."""
    findings: list[ValidationFinding] = []
    for trigger in iter_workflow_triggers(workflow_definition):
        if trigger.get("type") not in _WEBHOOK_STYLE_TRIGGER_TYPES:
            continue
        params = trigger.get("parameters")
        if not isinstance(params, dict):
            continue
        raw_ids = params.get("authorized_service_account_ids")
        if not isinstance(raw_ids, list):
            continue
        kept: list[str] = []
        for raw in raw_ids:
            raw_str = str(raw)
            if not _is_valid_uuid(raw_str):
                continue
            uid = UUID(raw_str)
            if uid in readable_ids:
                kept.append(str(uid))
        removed_count = len(raw_ids) - len(kept)
        if not removed_count and kept == raw_ids:
            continue
        params["authorized_service_account_ids"] = kept
        if removed_count:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.warning,
                    category=ValidationCategory.invalid_reference,
                    message=(
                        f"{removed_count} authorized service account(s) were removed during import because "
                        "they are unavailable for this workflow or you do not have permission to read them"
                    ),
                    node_id=trigger.get("id"),
                )
            )

    return findings


async def _extract_tool_parent_integration_ids(
    session: AsyncSession,
    workflow_definition: dict[str, Any],
) -> set[UUID]:
    """Look up the parent integration IDs for all selected tools."""
    tool_ids = _extract_tool_ids(workflow_definition)
    if not tool_ids:
        return set()
    parsed = [UUID(tid) for tid in tool_ids]
    result = await session.execute(select(Tool.integration_id).where(col(Tool.id).in_(parsed)).distinct())
    return {iid for iid in result.scalars().all() if iid is not None}


async def validate_workflow_service_accounts(
    session: AsyncSession,
    workflow_definition: dict[str, Any],
    project_id: UUID,
    user: User | None,
    evaluator: AuthzEvaluator | None,
    *,
    previous_definition: dict[str, Any] | None = None,
    is_import: bool = False,
) -> list[ValidationFinding]:
    """Check newly bound identities per trigger and preserve unchanged selections."""
    new_bindings = _trigger_account_bindings(workflow_definition) - _trigger_account_bindings(previous_definition or {})
    new_ids = {uid for _, _, uid in new_bindings}
    readable_ids = await _eligible_new_accounts(session, new_ids, project_id, user, evaluator)
    if is_import:
        return _sanitize_webhook_service_accounts(workflow_definition, readable_ids)
    if new_ids - readable_ids:
        msg = "One or more service accounts are unavailable for this workflow"
        raise AuthorizationDeniedError(msg)
    return []


async def validate_workflow_references(
    session: AsyncSession,
    workflow_definition: dict[str, Any],
    project_id: UUID,
    *,
    is_import: bool = False,
    allow_incomplete_subscriptions: bool = False,
    user: User | None = None,
    evaluator: AuthzEvaluator | None = None,
    previous_definition: dict[str, Any] | None = None,
) -> list[ValidationFinding]:
    """Validate all external references in a workflow definition.

    Integrations produce hard errors (required for node execution).
    Unavailable tools are always auto-cleared with warnings.

    LLM model handling depends on context:
    - Normal save/publish (is_import=False): missing/disabled models raise hard errors.
    - Import (is_import=True): missing/disabled models are auto-cleared with warnings,
      allowing the workflow to be imported in a draft state.
    - Import (is_import=True): missing webhook/EDA authorized service accounts are
      removed from the definition with warnings (bindings are skipped).

    A form prompt produces an error finding when none of its listed responder users exist
    and are enabled and none of its listed groups exist, because nobody could respond.

    Returns findings for auto-cleared resources and form prompts nobody could respond to.
    """
    model_integration_ids, model_findings = await _validate_llm_model_references(
        session, workflow_definition, allow_cleanup=is_import
    )
    tool_integration_ids = await _extract_tool_parent_integration_ids(session, workflow_definition)
    await _validate_integration_scope(
        session, workflow_definition, project_id, model_integration_ids | tool_integration_ids
    )
    for trigger in workflow_definition.get("triggers", []):
        if not isinstance(trigger, dict) or trigger.get("type") != NodeType.EVENT_SUBSCRIBE_TRIGGER:
            continue
        validate_parameters = (
            validate_event_subscribe_draft_parameters
            if allow_incomplete_subscriptions
            else validate_event_subscribe_parameters
        )
        try:
            config = validate_parameters(trigger.get("parameters", {}))
        except (TypeError, ValueError) as exc:
            msg = "Invalid Event Subscribe parameters or Integration type"
            raise SafeValueError(msg) from exc
        # Existence/enablement is already enforced by _validate_integration_scope above;
        # this guard is defensive and narrows the type before the type-aware re-validation.
        if config.integration_id is None:
            continue
        integration = await session.get(Integration, config.integration_id)
        if integration is None:
            msg = "One or more selected integrations are no longer available"
            raise SafeValueError(msg)
        try:
            validate_parameters(trigger["parameters"], integration_type=integration.integration_type)
        except (TypeError, ValueError) as exc:
            msg = "Invalid Event Subscribe parameters or Integration type"
            raise SafeValueError(msg) from exc
    await _validate_integration_types(session, workflow_definition)
    tool_findings = await _clean_unavailable_tool_selections(session, workflow_definition)
    sa_findings = await validate_workflow_service_accounts(
        session,
        workflow_definition,
        project_id,
        user,
        evaluator,
        previous_definition=previous_definition,
        is_import=is_import,
    )
    responder_findings = await collect_form_prompt_responder_findings(session, workflow_definition)
    return model_findings + tool_findings + sa_findings + responder_findings
