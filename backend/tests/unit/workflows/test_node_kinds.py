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


@pytest.mark.parametrize("effect", ["allow", "deny"])
@pytest.mark.parametrize("metadata", [{"kind": "script_bash"}, {"team": "ops"}])
def test_resource_metadata_condition_on_step_type_rejected(effect: str, metadata: dict[str, Any]) -> None:
    """Step-type evaluation never supplies resource metadata, so such a deny could never fire."""
    error = validate_node_kind_statements(
        [{"actions": ["step_type:write"], "effect": effect, "conditions": {"resource_metadata": metadata}}]
    )
    assert error is not None
    assert "resource_metadata" in error


def test_empty_resource_metadata_condition_on_step_type_allowed() -> None:
    """An empty metadata object matches every step type and is harmless."""
    assert (
        validate_node_kind_statements([{"actions": ["step_type:write"], "conditions": {"resource_metadata": {}}}])
        is None
    )


@pytest.mark.parametrize(
    "conditions",
    [
        {"user_labels": {"team": "ops"}},
        {"user_labels_not": {"team": "ops"}},
        {"user_metadata": {"department": "finance"}},
    ],
)
def test_user_attribute_conditions_on_step_type_still_valid(conditions: dict[str, Any]) -> None:
    """User labels and metadata are populated on the step-type path and stay supported."""
    assert validate_node_kind_statements([{"actions": ["step_type:write"], "conditions": conditions}]) is None


def test_resource_metadata_on_other_resources_unchanged() -> None:
    """Only step-type statements restrict condition keys."""
    assert (
        validate_node_kind_statements(
            [{"actions": ["workflow:read"], "conditions": {"resource_metadata": {"kind": "custom"}}}]
        )
        is None
    )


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


@pytest.mark.parametrize("value", [5, 2.5, True, "manual_trigger", {"type": "script_bash"}, None])
def test_step_types_in_definitions_skips_non_list_collections(value: object) -> None:
    """Malformed raw-dict definitions must not turn saves or reads into a 500."""
    assert step_types_in_definitions([{"nodes": value, "triggers": value}]) == []


def test_step_types_in_definitions_collects_from_healthy_collection_alongside_malformed_one() -> None:
    """A malformed nodes collection does not hide the triggers' step types."""
    definition = {"nodes": 5, "triggers": [{"type": "manual_trigger"}]}
    assert step_types_in_definitions([definition]) == ["manual_trigger"]
