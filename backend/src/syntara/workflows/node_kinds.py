"""Step-type identifiers and labels for authoring policies.

Policies may target any non-empty ``kind`` string, including types not yet
registered. Registration does not enforce permissions on workflow writes.
"""

from collections.abc import Mapping
from typing import Any

from syntara.workflow_core.models import NodeType
from syntara.workflows.models.validation_finding import (
    ValidationCategory,
    ValidationFinding,
    ValidationSeverity,
)

NODE_RESOURCE_TYPE = "step_type"
NODE_KIND_LABEL = "kind"
NODE_ACTION_WRITE = "write"
# Step types reserved for system workflows: they stay out of the authoring
# catalog, and caller-submitted definitions that use them are refused.
SYSTEM_ONLY_NODE_KINDS: frozenset[str] = frozenset({NodeType.INTERNAL_ACTIVITY.value})
NODE_KINDS: frozenset[str] = frozenset(
    node_type.value for node_type in NodeType if node_type.value not in SYSTEM_ONLY_NODE_KINDS
)
NODE_KIND_DISPLAY_LABELS: dict[str, str] = {
    "manual_trigger": "Manual trigger",
    "form_trigger": "Form trigger",
    "scheduled_trigger": "Schedule trigger",
    "webhook_trigger": "Webhook trigger",
    "eda_trigger": "Event-Driven Ansible trigger",
    "condition": "Conditional",
    "converge": "Converge",
    "loop": "Loop",
    "switch": "Switch",
    "wait": "Wait",
    "aap_job_template": "AAP Job Template",
    "aap_workflow_job_template": "AAP Workflow Template",
    "agentic": "Task Agent",
    "approval": "Approval",
    "form_prompt": "Form prompt",
    "http_request": "REST API",
    "script_python": "Python Script",
    "script_bash": "Bash Script",
}


def node_kind_display_label(kind: str) -> str:
    """Human-readable label for a step type; falls back to title-cased kind."""
    return NODE_KIND_DISPLAY_LABELS.get(kind, kind.replace("_", " ").title())


def node_labels(node: dict[str, Any]) -> dict[str, str]:
    """Return the step type label without exposing step parameters."""
    kind = node.get("type")
    return {NODE_KIND_LABEL: kind} if isinstance(kind, str) and kind else {}


def step_types_in_definitions(definitions: list[Mapping[str, Any]]) -> list[str]:
    """Return sorted distinct step type identifiers from workflow definitions."""
    return sorted(
        {
            labels[NODE_KIND_LABEL]
            for definition in definitions
            for collection in ("nodes", "triggers")
            for node in (definition.get(collection) or [])
            if isinstance(node, dict) and (labels := node_labels(node))
        }
    )


def system_only_node_kind_message(kind: str) -> str:
    """User-safe message for a system-only step type in a caller-submitted definition."""
    return f"Node type '{kind}' is reserved for system workflows; user-authored workflow definitions cannot contain it."


def system_only_node_kind_findings(definition: Mapping[str, Any]) -> list[ValidationFinding]:
    """Error findings for system-only step types used in a caller-submitted definition.

    One error finding per node that uses a system-only step type, with the
    node id attached so clients can point at the offending step. Tolerates
    malformed definitions (collections that are not lists, nodes without an
    id): schema validation reports those, so this check only looks at
    well-formed entries.
    """
    findings: list[ValidationFinding] = []
    seen: set[tuple[str, str | None]] = set()
    for collection in ("nodes", "triggers"):
        entries = definition.get(collection)
        if not isinstance(entries, list):
            continue
        for node in entries:
            if not isinstance(node, dict) or not (labels := node_labels(node)):
                continue
            kind = labels[NODE_KIND_LABEL]
            if kind not in SYSTEM_ONLY_NODE_KINDS:
                continue
            node_id = node.get("id")
            key = (kind, node_id if isinstance(node_id, str) else None)
            if key in seen:
                continue
            seen.add(key)
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_violation,
                    message=system_only_node_kind_message(kind),
                    node_id=key[1],
                )
            )
    return findings


def _validate_kind_labels(labels: object, condition: str) -> str | None:
    if labels is None:
        return None
    if not isinstance(labels, dict):
        return f"Step type condition '{condition}' must be an object"
    unsupported = set(labels) - {NODE_KIND_LABEL}
    if unsupported:
        return f"Unsupported step type labels: {', '.join(sorted(unsupported))}. Only 'kind' is supported."
    if NODE_KIND_LABEL not in labels:
        return None
    kind = labels[NODE_KIND_LABEL]
    if not isinstance(kind, str) or not kind.strip():
        return "Step type kind must be a non-empty string"
    return None


def validate_node_kind_statements(statements: list[dict[str, Any]]) -> str | None:
    """Reject invalid kind selectors and unusable condition keys on step-type statements.

    Step-type evaluation supplies only the ``kind`` label — never resource
    metadata or any other condition input — so a condition the engine cannot
    satisfy (e.g. ``resource_metadata``) would silently never match and a deny
    would fail open. Conditions on other resources are left alone.
    """
    for statement in statements:
        if not any(action.partition(":")[0] == NODE_RESOURCE_TYPE for action in statement.get("actions", [])):
            continue
        conditions = statement.get("conditions")
        if conditions is None:
            continue
        if not isinstance(conditions, dict):
            return "Step type conditions must be an object"
        unsupported = set(conditions) - {"resource_labels", "resource_labels_not"}
        if unsupported:
            return (
                f"Step type statements do not support condition keys: {', '.join(sorted(unsupported))}. "
                "Only kind selectors ('resource_labels'/'resource_labels_not' with a 'kind' label) "
                "are supported; step-type evaluation supplies no other condition input."
            )
        for condition in ("resource_labels", "resource_labels_not"):
            error = _validate_kind_labels(conditions.get(condition), condition)
            if error:
                return error
    return None
