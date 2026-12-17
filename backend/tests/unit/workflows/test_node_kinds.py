"""The policy kind contract covers grantable authoring step types."""

import json
from pathlib import Path
from typing import Any

import pytest

from syntara.workflow_core.models import NodeType
from syntara.workflows.node_kinds import (
    NODE_KIND_DISPLAY_LABELS,
    NODE_KINDS,
    node_kind_display_label,
    node_labels,
    step_types_in_definitions,
    validate_node_kind_statements,
)

_SYSTEM_ONLY_NODE_TYPES = frozenset({NodeType.INTERNAL_ACTIVITY.value})
_GRANTABLE_NODE_TYPES = sorted(NODE_KINDS)


def test_display_labels_cover_every_grantable_kind() -> None:
    """Adding a grantable step type requires an explicit display label."""
    assert set(NODE_KIND_DISPLAY_LABELS) == NODE_KINDS


@pytest.mark.parametrize(
    ("kind", "label"),
    [
        ("manual_trigger", "Manual trigger"),
        ("eda_trigger", "Event-Driven Ansible trigger"),
        ("agentic", "Task Agent"),
        ("http_request", "REST API"),
        ("future_step_type", "Future Step Type"),
    ],
)
def test_node_kind_display_label(kind: str, label: str) -> None:
    """Use builder terminology, with readable labels for unrecognized kinds."""
    assert node_kind_display_label(kind) == label


def test_registry_and_schema_catalog_cover_all_node_types() -> None:
    """Catalog matches the full enum; grantable kinds exclude system-only types."""
    catalog_path = (
        Path(__file__).resolve().parents[3] / "src/syntara/schemas/workflows/v2/catalog/node_type_catalog.json"
    )
    catalog = json.loads(catalog_path.read_text())
    all_node_types = {node_type.value for node_type in NodeType}
    catalog_types = {entry["type"] for entry in catalog["node_types"]}
    assert catalog_types == all_node_types
    assert all_node_types - _SYSTEM_ONLY_NODE_TYPES == NODE_KINDS
    assert _SYSTEM_ONLY_NODE_TYPES.isdisjoint(NODE_KINDS)


@pytest.mark.parametrize("kind", _GRANTABLE_NODE_TYPES)
@pytest.mark.parametrize("condition", ["resource_labels", "resource_labels_not"])
def test_every_grantable_kind_is_valid(kind: str, condition: str) -> None:
    """Triggers and flow-control types use the same contract as actions."""
    statements = [{"actions": ["step_type:write"], "conditions": {condition: {"kind": kind}}}]
    assert validate_node_kind_statements(statements) is None


@pytest.mark.parametrize(
    "kind",
    ["scritp", "future_step_type", NodeType.INTERNAL_ACTIVITY.value],
)
@pytest.mark.parametrize("condition", ["resource_labels", "resource_labels_not"])
def test_unknown_and_system_kinds_are_valid(kind: str, condition: str) -> None:
    """Policies can target kinds that are new or system-only."""
    error = validate_node_kind_statements([{"actions": ["step_type:write"], "conditions": {condition: {"kind": kind}}}])
    assert error is None


@pytest.mark.parametrize("kind", [[], None, "", "   "])
def test_malformed_kind_rejected(kind: object) -> None:
    """A kind selector must still be a non-empty string."""
    error = validate_node_kind_statements(
        [{"actions": ["step_type:write"], "conditions": {"resource_labels": {"kind": kind}}}]
    )
    assert error is not None
    assert "non-empty string" in error


@pytest.mark.parametrize("condition", ["resource_labels", "resource_labels_not"])
def test_null_kind_selector_rejected(condition: str) -> None:
    """A null selector value must be an explicit object, not an implicit wildcard."""
    statements = [{"actions": ["step_type:write"], "conditions": {condition: None}}]
    error = validate_node_kind_statements(statements)
    assert error is not None
    assert "must be an object" in error


@pytest.mark.parametrize("conditions", [None, {}, {"resource_labels": {}}, {"resource_labels_not": {}}])
def test_kind_condition_is_optional(conditions: dict[str, Any] | None) -> None:
    """A statement without kind targets every grantable step type."""
    assert validate_node_kind_statements([{"actions": ["step_type:write"], "conditions": conditions}]) is None


def test_other_resource_conditions_unchanged() -> None:
    """Other resources continue to accept arbitrary labels."""
    assert (
        validate_node_kind_statements(
            [{"actions": ["workflow:read"], "conditions": {"resource_labels": {"kind": "custom", "team": "ops"}}}]
        )
        is None
    )


_EFFECTS = ["allow", "deny"]


@pytest.mark.parametrize("effect", _EFFECTS)
@pytest.mark.parametrize(
    "conditions",
    [
        {"resource_metadata": {"owner": "ops"}},
        # Even a falsy value is rejected: the key can never be satisfied.
        {"resource_metadata": {}},
        {"user_labels": {"team": "platform"}},
        {"user_metadata": {"clearance": "high"}},
        {"group_labels": {"department": "engineering"}},
        {"principal_urn": "urn:example:principal"},
        {"resource_labels": {"kind": "script_bash"}, "user_labels": {"team": "platform"}},
    ],
)
def test_unsupported_step_type_condition_keys_rejected(effect: str, conditions: dict[str, Any]) -> None:
    """Step-type evaluation supplies only the kind label, so other keys would never match."""
    statements = [{"effect": effect, "actions": ["step_type:write"], "conditions": conditions}]
    error = validate_node_kind_statements(statements)
    assert error is not None
    assert "do not support condition keys" in error
    unsupported = set(conditions) - {"resource_labels", "resource_labels_not"}
    assert all(key in error for key in unsupported)


@pytest.mark.parametrize("effect", _EFFECTS)
@pytest.mark.parametrize("condition", ["resource_labels", "resource_labels_not"])
def test_kind_selectors_remain_valid_for_both_effects(effect: str, condition: str) -> None:
    """The allowlist keeps the two kind selectors working for allow and deny."""
    statements = [
        {"effect": effect, "actions": ["step_type:write"], "conditions": {condition: {"kind": "script_bash"}}}
    ]
    assert validate_node_kind_statements(statements) is None


@pytest.mark.parametrize("node", [{}, {"type": None}, {"type": ""}, {"type": []}])
def test_node_labels_without_a_type(node: dict[str, Any]) -> None:
    """Incomplete steps have no policy labels."""
    assert node_labels(node) == {}


def test_node_labels_excludes_parameters() -> None:
    """Parameters are neither policy selectors nor exposed resource labels."""
    assert node_labels({"type": "script_bash", "parameters": {"code": "secret"}}) == {"kind": "script_bash"}


def test_step_types_in_definitions_are_sorted_distinct_and_include_triggers() -> None:
    assert step_types_in_definitions(
        [
            {"triggers": [{"type": "manual_trigger"}], "nodes": [{"type": "script_bash"}, {"type": "wait"}]},
            {"triggers": [{"type": "manual_trigger"}], "nodes": [{"type": "script_bash"}]},
        ]
    ) == ["manual_trigger", "script_bash", "wait"]
