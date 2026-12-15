"""Validate that a form prompt lists at least one responder who could respond.

Form prompt nodes store responder usernames and group names so workflows stay portable
across export and import. When the step starts, the runtime resolves those names and fails
the step if none of them resolve. This check surfaces that problem, with the same message,
when the workflow is saved. Names are matched the same way the runtime matches them: exact,
case-sensitive matches on ``User.username`` and ``Group.name``.

Users must also be enabled, because a disabled user can't sign in to respond. Permissions
are not checked here; the submit route remains the only place that decides whether a user
may submit, so this check can't drift from it.

Only the case where nobody listed could respond is reported. A list where some responders
are missing or disabled produces no finding.
"""

from typing import Any

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.models import Group, User
from syntara.forms.exceptions import FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE
from syntara.workflow_core.models import NodeType
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationFinding, ValidationSeverity
from syntara.workflows.validators.template_expressions import TEMPLATE_PATTERN


def _literal_names(value: object) -> list[str] | None:
    """Return the literal names in a responder list.

    Returns None when the list contains a template expression, because those names are
    only known at runtime. Values that aren't lists of strings are left to schema
    validation and treated as empty here.
    """
    if not isinstance(value, list):
        return []
    names: list[str] = []
    for name in value:
        if not isinstance(name, str):
            continue
        if TEMPLATE_PATTERN.search(name):
            return None
        names.append(name)
    return names


def _form_prompt_responder_names(
    workflow_definition: dict[str, Any],
) -> list[tuple[dict[str, Any], list[str], list[str]]]:
    """Return (node, usernames, group names) for form prompts with only literal responders."""
    raw_nodes = workflow_definition.get("nodes")
    if not isinstance(raw_nodes, list):
        return []
    result: list[tuple[dict[str, Any], list[str], list[str]]] = []
    for node in raw_nodes:
        if not isinstance(node, dict) or node.get("type") != NodeType.FORM_PROMPT:
            continue
        if not isinstance(node.get("id"), str) or not node["id"]:
            continue
        params = node.get("parameters")
        if not isinstance(params, dict):
            continue
        usernames = _literal_names(params.get("responder_users"))
        group_names = _literal_names(params.get("responder_groups"))
        if usernames is None or group_names is None:
            continue
        if usernames or group_names:
            result.append((node, usernames, group_names))
    return result


async def collect_form_prompt_responder_findings(
    session: AsyncSession,
    workflow_definition: dict[str, Any],
) -> list[ValidationFinding]:
    """Return an error for each form prompt where nobody listed could respond.

    A node is reported when it lists responder users or groups, none of the listed users
    exist and are enabled, and none of the listed groups exist. Nodes with any template
    expression in their responder lists are skipped.
    """
    nodes = _form_prompt_responder_names(workflow_definition)
    if not nodes:
        return []

    all_usernames = {name for _, usernames, _ in nodes for name in usernames}
    all_group_names = {name for _, _, group_names in nodes for name in group_names}
    enabled_usernames: set[str] = set()
    existing_group_names: set[str] = set()
    if all_usernames:
        result = await session.execute(
            select(User.username).where(col(User.username).in_(all_usernames), col(User.is_enabled).is_(True))
        )
        enabled_usernames = set(result.scalars().all())
    if all_group_names:
        result = await session.execute(select(Group.name).where(col(Group.name).in_(all_group_names)))
        existing_group_names = set(result.scalars().all())

    findings: list[ValidationFinding] = []
    for node, usernames, group_names in nodes:
        if enabled_usernames.intersection(usernames) or existing_group_names.intersection(group_names):
            continue
        findings.append(
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.invalid_reference,
                message=FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE,
                node_id=node["id"],
                field_path="parameters.responder_users" if usernames else "parameters.responder_groups",
            )
        )
    return findings
