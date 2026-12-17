"""Tests for JSONB field size validation helpers."""

from typing import Any

import pytest
from pydantic import ValidationError

from syntara.core.constants import FieldLimits, JsonbLimits
from syntara.core.exceptions import SafeValueError
from syntara.core.jsonb_limits import (
    serialized_json_size,
    validate_jsonb_size,
    validate_labels_dict,
    validate_workflow_definition_json,
)
from syntara.workflows.models.workflow import WorkflowCreate, WorkflowUpdate


class TestSerializedJsonSize:
    """Tests for serialized_json_size."""

    def test_empty_dict(self) -> None:
        assert serialized_json_size({}) == 2

    def test_string_value(self) -> None:
        assert serialized_json_size("abc") == 5


class TestValidateJsonbSize:
    """Tests for validate_jsonb_size."""

    def test_accepts_small_payload(self) -> None:
        assert validate_jsonb_size({"a": 1}, field_name="input_data") == {"a": 1}

    def test_rejects_large_payload(self) -> None:
        huge = {"key": "x" * JsonbLimits.MAX_FIELD_BYTES}
        with pytest.raises(SafeValueError, match="input_data exceeds maximum"):
            validate_jsonb_size(huge, field_name="input_data")


class TestValidateLabelsDict:
    """Tests for validate_labels_dict."""

    def test_accepts_valid_labels(self) -> None:
        labels = {"env": "prod", "team": "platform"}
        assert validate_labels_dict(labels) == labels

    def test_rejects_too_many_labels(self) -> None:
        labels = {f"k{i}": "v" for i in range(FieldLimits.MAX_LABELS_COUNT + 1)}
        with pytest.raises(SafeValueError, match="maximum is"):
            validate_labels_dict(labels)

    def test_rejects_long_key(self) -> None:
        key = "k" * (FieldLimits.MAX_LABEL_KEY_LENGTH + 1)
        with pytest.raises(SafeValueError, match="key exceeds maximum length"):
            validate_labels_dict({key: "v"})

    def test_rejects_long_value(self) -> None:
        value = "v" * (FieldLimits.MAX_LABEL_VALUE_LENGTH + 1)
        with pytest.raises(SafeValueError, match="value for key"):
            validate_labels_dict({"env": value})

    def test_rejects_total_serialized_size(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(FieldLimits, "MAX_LABELS_BYTES", 20)
        with pytest.raises(SafeValueError, match="labels exceeds maximum serialized size"):
            validate_labels_dict({"environment": "production", "region": "us-east-1"})


def _minimal_workflow_definition() -> dict[str, Any]:
    return {
        "schema_version": "2.1.0",
        "name": "test",
        "triggers": [{"id": "t1", "type": "manual_trigger", "parameters": {}}],
        "nodes": [{"id": "n1", "type": "script_python", "parameters": {"code": "pass"}}],
        "edges": [{"from": "t1", "to": "n1"}],
    }


class TestValidateWorkflowDefinitionJson:
    """Tests for validate_workflow_definition_json."""

    def test_accepts_small_definition(self) -> None:
        definition: dict[str, list[Any]] = {"nodes": [], "edges": []}
        assert validate_workflow_definition_json(definition) == definition

    def test_rejects_oversized_definition(self) -> None:
        definition: dict[str, str] = {"blob": "x" * JsonbLimits.MAX_WORKFLOW_DEFINITION_BYTES}
        with pytest.raises(SafeValueError, match="workflow_definition exceeds maximum"):
            validate_workflow_definition_json(definition)

    def test_size_check_ignores_generated_form_response_schemas(self) -> None:
        definition = _minimal_workflow_definition()
        definition["nodes"][0]["type"] = "form_prompt"
        definition["nodes"][0]["parameters"] = {
            "form_definition": {"fields": []},
            "response_schema": {"enum": ["x" * JsonbLimits.MAX_WORKFLOW_DEFINITION_BYTES]},
        }

        assert serialized_json_size(definition) > JsonbLimits.MAX_WORKFLOW_DEFINITION_BYTES
        result = validate_workflow_definition_json(definition)

        assert result is not definition
        assert "response_schema" not in result["nodes"][0]["parameters"]
        assert "response_schema" in definition["nodes"][0]["parameters"]
        assert (
            result["nodes"][0]["parameters"]["form_definition"]
            is definition["nodes"][0]["parameters"]["form_definition"]
        )

    def test_skips_non_dict_values(self) -> None:
        assert validate_workflow_definition_json(None) is None

    def test_rejects_too_many_nodes(self) -> None:
        defn = _minimal_workflow_definition()
        defn["nodes"] = [
            {"id": f"n{i}", "type": "script_python", "parameters": {}}
            for i in range(JsonbLimits.MAX_WORKFLOW_NODES + 1)
        ]
        with pytest.raises(SafeValueError, match="too many nodes"):
            validate_workflow_definition_json(defn)

    def test_accepts_node_count_at_limit(self) -> None:
        defn = _minimal_workflow_definition()
        defn["nodes"] = [
            {"id": f"n{i}", "type": "script_python", "parameters": {}} for i in range(JsonbLimits.MAX_WORKFLOW_NODES)
        ]
        result = validate_workflow_definition_json(defn)
        assert result is defn

    def test_rejects_too_many_edges(self) -> None:
        defn = _minimal_workflow_definition()
        defn["edges"] = [{"from": "t1", "to": "n1"}] * (JsonbLimits.MAX_WORKFLOW_EDGES + 1)
        with pytest.raises(SafeValueError, match="too many edges"):
            validate_workflow_definition_json(defn)

    def test_accepts_edge_count_at_limit(self) -> None:
        defn = _minimal_workflow_definition()
        defn["edges"] = [{"from": "t1", "to": "n1"}] * JsonbLimits.MAX_WORKFLOW_EDGES
        result = validate_workflow_definition_json(defn)
        assert result is defn

    def test_rejects_too_many_triggers(self) -> None:
        defn = _minimal_workflow_definition()
        defn["triggers"] = [
            {"id": f"t{i}", "type": "manual_trigger", "parameters": {}}
            for i in range(JsonbLimits.MAX_WORKFLOW_TRIGGERS + 1)
        ]
        with pytest.raises(SafeValueError, match="too many triggers"):
            validate_workflow_definition_json(defn)

    def test_accepts_trigger_count_at_limit(self) -> None:
        defn = _minimal_workflow_definition()
        defn["triggers"] = [
            {"id": f"t{i}", "type": "manual_trigger", "parameters": {}}
            for i in range(JsonbLimits.MAX_WORKFLOW_TRIGGERS)
        ]
        result = validate_workflow_definition_json(defn)
        assert result is defn


def test_workflow_update_rejects_oversized_labels() -> None:
    """WorkflowUpdate.labels must enforce LabelsField validation at the model layer."""
    with pytest.raises(ValidationError):
        WorkflowUpdate(labels={f"k{i}": "v" * 100 for i in range(1000)})


def test_workflow_create_rejects_oversized_definition() -> None:
    """WorkflowCreate.workflow_definition enforces size cap at the model layer."""
    huge_definition: dict[str, str] = {"blob": "x" * JsonbLimits.MAX_WORKFLOW_DEFINITION_BYTES}
    with pytest.raises(ValidationError):
        WorkflowCreate(name="test", workflow_definition=huge_definition)


def test_workflow_create_rejects_too_many_nodes() -> None:
    """WorkflowCreate.workflow_definition enforces node count cap at the model layer."""
    defn = {
        "schema_version": "2.1.0",
        "name": "test",
        "triggers": [],
        "nodes": [{"id": f"n{i}"} for i in range(JsonbLimits.MAX_WORKFLOW_NODES + 1)],
        "edges": [],
    }
    with pytest.raises(ValidationError):
        WorkflowCreate(name="test", workflow_definition=defn)


def test_workflow_create_rejects_too_many_edges() -> None:
    """WorkflowCreate.workflow_definition enforces edge count cap at the model layer."""
    defn = {
        "schema_version": "2.1.0",
        "name": "test",
        "triggers": [],
        "nodes": [],
        "edges": [{"from": "a", "to": "b"}] * (JsonbLimits.MAX_WORKFLOW_EDGES + 1),
    }
    with pytest.raises(ValidationError):
        WorkflowCreate(name="test", workflow_definition=defn)


def test_workflow_create_rejects_too_many_triggers() -> None:
    """WorkflowCreate.workflow_definition enforces trigger count cap at the model layer."""
    defn = {
        "schema_version": "2.1.0",
        "name": "test",
        "triggers": [
            {"id": f"t{i}", "type": "manual_trigger", "parameters": {}}
            for i in range(JsonbLimits.MAX_WORKFLOW_TRIGGERS + 1)
        ],
        "nodes": [],
        "edges": [],
    }
    with pytest.raises(ValidationError):
        WorkflowCreate(name="test", workflow_definition=defn)
