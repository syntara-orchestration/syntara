"""Unit tests for OrchestratorWorkflow form_prompt context preparation methods.

Tests cover:
- _prepare_form_prompt_input: assembling the named input for create_form_prompt_activity
- _execute_form_prompt_node: dispatch routing, timeout handling, and fallback behavior
- _expire_form_prompts, _cancel_form_prompts: cleanup operations
- _fail_detached_form_prompt_activity: Temporal activity resolution
"""

import asyncio
import copy
import json
from collections.abc import Generator
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock, MagicMock, PropertyMock, patch
from uuid import uuid4

import pytest
from temporalio.exceptions import ActivityError, ApplicationError
from temporalio.exceptions import TimeoutError as TemporalTimeoutError

from syntara.core.exceptions import SafeValueError
from syntara.workflow_core.graph import ActivityNode, WorkflowGraph
from syntara.workflow_core.graph_backend import InMemoryGraphBackend
from syntara.workflow_core.utils.namespace_resolver import NamespaceResolver
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from tests.unit.workflows.workflow_engine.conftest import init_workflow_runtime


@pytest.fixture(autouse=True)
def _mock_temporal_workflow() -> Generator[MagicMock]:
    """Mock the Temporal workflow module."""
    mock_logger = MagicMock()
    with (
        patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow") as mock_wf,
        patch("syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow", mock_wf),
    ):
        mock_wf.logger = mock_logger
        mock_wf.info.return_value = MagicMock(workflow_id="test-wf-id", run_id="test-run-id")
        mock_wf.now.return_value = datetime(2026, 4, 10, 12, 0, 0, tzinfo=UTC)
        yield mock_wf


def _make_workflow(
    execution_id: str = "exec-123",
    resolver: NamespaceResolver | None = None,
) -> OrchestratorWorkflow:
    """Create an OrchestratorWorkflow with initialized state, bypassing __init__."""
    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.execution_id = execution_id
    wf._project_id = "00000000-0000-0000-0000-000000000001"
    wf.skipped_nodes = set()
    wf.failed_nodes = {}
    wf._cof_failed_nodes = set()
    wf.resolver = resolver if resolver is not None else NamespaceResolver()
    wf.node_inputs = {}
    wf.node_control_data = {}
    wf.loop_state = {}
    wf.loop_body_map = {}
    wf.loop_iteration_results = {}
    wf._timeout_tasks = {}
    wf._timed_out_converge_nodes = set()
    wf._detached_nodes = set()
    wf._converge_branch_nodes = {}
    wf._secret_values = set()
    wf._runtime_settings = {}
    init_workflow_runtime(wf)
    wf.pre_resolved_outputs = {}
    wf.stop_after_nodes = set()
    return wf


def _build_form_prompt_graph(*, with_predecessor: bool = True, with_successor: bool = True) -> WorkflowGraph:
    """Build a graph with a form_prompt node.

    Structure: trigger -> [scan ->] form_prompt -> [process]
    """
    backend = InMemoryGraphBackend()
    backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
    backend.add_node(
        "form1",
        {
            "id": "form1",
            "type": "form_prompt",
            "name": "Data Collection",
            "parameters": {},
        },
    )

    if with_predecessor:
        backend.add_node(
            "scan",
            {"id": "scan", "type": "script", "name": "Scan Data", "parameters": {}},
        )
        backend.add_edge("trigger", "scan", None)
        backend.add_edge("scan", "form1", None)
    else:
        backend.add_edge("trigger", "form1", None)

    if with_successor:
        backend.add_node(
            "process",
            {"id": "process", "type": "script", "name": "Process Data", "parameters": {}},
        )
        backend.add_edge("form1", "process", {"from_port": "submitted"})

    graph = WorkflowGraph(backend)
    graph.metadata = {"name": "Data Pipeline"}
    return graph


class TestPrepareFormPromptArgs:
    """Tests for _prepare_form_prompt_input method."""

    @pytest.mark.asyncio
    async def test_basic_form_prompt_args(self) -> None:
        """Returns one named input object with all required fields."""
        resolver = NamespaceResolver()
        resolver.set_namespace("trigger", {"source": "api"})
        wf = _make_workflow(execution_id="exec-456", resolver=resolver)
        graph = _build_form_prompt_graph()
        node = ActivityNode("form1", "form_prompt", {}, name="Data Collection")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, node.parameters)

        assert set(args) == {
            "execution_id",
            "prompt_node_id",
            "name",
            "form_definition",
            "timeout_at",
            "responder_user_ids",
            "responder_group_ids",
            "responders_configured",
            "project_id",
            "loop_iteration_path",
            "temporal_activity_id",
            "message",
            "submit_label",
            "success_message",
        }
        assert args["execution_id"] == "exec-456"
        assert args["prompt_node_id"] == "form1"
        assert args["name"] == "Data Collection"
        assert args["form_definition"] == {}
        assert args["responder_user_ids"] == []
        assert args["responder_group_ids"] == []
        assert args["responders_configured"] is False
        assert args["loop_iteration_path"] == []
        assert args["temporal_activity_id"] == "form1"

    @pytest.mark.asyncio
    async def test_form_prompt_args_inside_loop(self) -> None:
        """Loop-body form_prompts keep the canvas node id; path and Temporal id carry the index."""
        wf = _make_workflow()
        wf.loop_body_map["form1"] = "loop"
        wf.node_control_data["loop"] = {"current_index": 1, "next_port": "iterate"}
        graph = _build_form_prompt_graph()
        node = ActivityNode("form1", "form_prompt", {}, name="Data Collection")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, node.parameters)

        assert args["prompt_node_id"] == "form1"
        assert args["loop_iteration_path"] == [1]
        assert args["temporal_activity_id"] == "form1_iter_1"

    @pytest.mark.asyncio
    async def test_form_prompt_args_with_responder_config(self) -> None:
        """Responder users and groups are correctly resolved to UUIDs."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        config = {
            "responder_users": ["alice", "bob"],
            "responder_groups": ["data-team"],
        }
        node = ActivityNode("form1", "form_prompt", config, name="Data Entry")

        alice_id = str(uuid4())
        bob_id = str(uuid4())
        data_team_id = str(uuid4())

        mock_execute = AsyncMock(return_value={"user_ids": [alice_id, bob_id], "group_ids": [data_team_id]})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, config)

        assert args["responder_user_ids"] == [alice_id, bob_id]
        assert args["responder_group_ids"] == [data_team_id]
        assert args["responders_configured"] is True

        # Verify the resolution activity was called
        mock_execute.assert_called_once()
        call_kwargs = mock_execute.call_args.kwargs
        assert call_kwargs["args"] == [["alice", "bob"], ["data-team"]]

    @pytest.mark.asyncio
    async def test_all_configured_names_unresolvable_fails_form_prompt_node(self) -> None:
        """A configured restriction with no resolved IDs fails before creating a prompt."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        config = {"responder_users": ["missing-user"], "responder_groups": ["missing-group"]}
        node = ActivityNode("form1", "form_prompt", config, name="Restricted form")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
            patch("syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.logger.warning") as warning,
            pytest.raises(SafeValueError, match="none of its configured responders could be resolved"),
        ):
            await wf._execute_form_prompt_node(node, graph, config)

        assert mock_execute.await_count == 1
        assert mock_execute.call_args.args[0] == "resolve_approvers"
        warning.assert_called_once()

    @pytest.mark.asyncio
    async def test_responders_configured_true_with_partial_resolution(self) -> None:
        """Partially resolved responder lists keep the restriction flag and resolved IDs."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        config = {
            "responder_users": ["alice", "missing-user"],
            "responder_groups": ["missing-group"],
        }
        node = ActivityNode("form1", "form_prompt", config, name="Restricted form")
        alice_id = str(uuid4())

        mock_execute = AsyncMock(return_value={"user_ids": [alice_id], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, config)

        assert args["responders_configured"] is True
        assert args["responder_user_ids"] == [alice_id]
        assert args["responder_group_ids"] == []

    @pytest.mark.asyncio
    async def test_responders_configured_false_for_empty_authored_lists(self) -> None:
        """Empty user and group lists preserve the permission-based fallback."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        config: dict[str, Any] = {"responder_users": [], "responder_groups": []}
        node = ActivityNode("form1", "form_prompt", config, name="Unrestricted form")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, config)

        assert args["responders_configured"] is False
        assert mock_execute.call_args.kwargs["args"] == [[], []]

    @pytest.mark.asyncio
    async def test_blank_responder_names_fail_node_as_unresolved_restrictions(self) -> None:
        """Blank authored entries remain configured, resolve to no IDs, and fail safely."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        config = {"responder_users": [""], "responder_groups": ["  "]}
        node = ActivityNode("form1", "form_prompt", config, name="Restricted form")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
            pytest.raises(SafeValueError, match="none of its configured responders could be resolved"),
        ):
            await wf._prepare_form_prompt_input(node, graph, config)

        assert mock_execute.call_args.kwargs["args"] == [[""], ["  "]]

    @pytest.mark.asyncio
    async def test_bare_responder_string_fails_workflow_configuration(self) -> None:
        """A bare string is rejected instead of reaching the resolver as characters."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        config = {"responder_users": "alice"}
        node = ActivityNode("form1", "form_prompt", config, name="Restricted form")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            with pytest.raises(SafeValueError, match=r"responder_users.*list of names"):
                await wf._prepare_form_prompt_input(node, graph, config)

        mock_execute.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_unexpected_responder_value_fails_workflow(self) -> None:
        """Malformed responder data fails instead of falling back to unrestricted access."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        config = {"responder_users": 42}
        node = ActivityNode("form1", "form_prompt", config, name="Restricted form")

        with pytest.raises(SafeValueError, match="responder_users"):
            await wf._prepare_form_prompt_input(node, graph, config)

    @pytest.mark.asyncio
    async def test_timeout_at_computed_from_response_window(self) -> None:
        """timeout_at is ISO string set to now + response_window when configured."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        node = ActivityNode("form1", "form_prompt", {"response_window": 1800}, name="Form")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, {"response_window": 1800})

        timeout_at = args["timeout_at"]
        assert timeout_at is not None
        parsed = datetime.fromisoformat(timeout_at)
        mock_now = datetime(2026, 4, 10, 12, 0, 0, tzinfo=UTC)
        assert parsed == mock_now + timedelta(seconds=1800)

    @pytest.mark.asyncio
    async def test_name_fallback_to_node_id(self) -> None:
        """Name falls back to 'Form prompt for {id}' when config has no name."""
        wf = _make_workflow()
        backend = InMemoryGraphBackend()
        backend.add_node("trigger", {"id": "trigger", "type": "manual_trigger", "parameters": {}})
        backend.add_node("my_form", {"id": "my_form", "type": "form_prompt", "parameters": {}})
        backend.add_node("next", {"id": "next", "type": "script", "name": "Next Step", "parameters": {}})
        backend.add_edge("trigger", "my_form", None)
        backend.add_edge("my_form", "next", {"from_port": "submitted"})
        graph = WorkflowGraph(backend)
        graph.metadata = {"name": "Test"}
        node = ActivityNode("my_form", "form_prompt", {})

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, node.parameters)

        assert args["name"] == "Form prompt for my_form"

    @pytest.mark.asyncio
    async def test_form_definition_passed_through(self) -> None:
        """A valid static form_definition from resolved parameters passes through unchanged."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        form_def = {
            "fields": [
                {
                    "type": "dropdown",
                    "value_name": "region",
                    "label": "Region",
                    "options": {"source": "static", "values": [{"display_label": "US", "value": "us"}]},
                }
            ]
        }
        config = {"form_definition": form_def}
        node = ActivityNode("form1", "form_prompt", config, name="Form")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, config)

        assert args["form_definition"] == form_def

    @pytest.mark.asyncio
    async def test_message_scrubbed_and_truncated(self) -> None:
        """Message field is scrubbed of secrets and truncated."""
        wf = _make_workflow()
        wf._secret_values = {"secret123"}
        graph = _build_form_prompt_graph()
        config = {"message": "Please enter secret123 carefully"}
        node = ActivityNode("form1", "form_prompt", config, name="Form")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, config)

        message = args["message"]
        assert message is not None
        assert "secret123" not in message
        assert "[REDACTED]" in message

    @pytest.mark.asyncio
    async def test_presentation_fields_passed_through(self) -> None:
        """submit_label and success_message are passed through."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        config = {
            "submit_label": "Send",
            "success_message": "Thanks!",
        }
        node = ActivityNode("form1", "form_prompt", config, name="Form")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            args = await wf._prepare_form_prompt_input(node, graph, config)

        assert args["submit_label"] == "Send"
        assert args["success_message"] == "Thanks!"

    @pytest.mark.asyncio
    async def test_missing_submitted_successor_raises(self) -> None:
        """A form prompt with nothing wired to 'submitted' has no destination for a response."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph(with_successor=False)
        node = ActivityNode("form1", "form_prompt", {}, name="Data Collection")

        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})
        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
            pytest.raises(SafeValueError, match="no submitted successor"),
        ):
            await wf._prepare_form_prompt_input(node, graph, node.parameters)


class TestPrepareFormPromptArgsDynamicOptions:
    """Dynamic options are resolved after interpolation and before any activity."""

    @staticmethod
    def _dynamic_field(
        field_type: str,
        value_name: str,
        expression: str,
        **option_keys: str,
    ) -> dict[str, Any]:
        return {
            "type": field_type,
            "value_name": value_name,
            "label": value_name.title(),
            "options": {
                "source": "dynamic",
                "expression": expression,
                "label_key": "display_label",
                "value_key": "value",
                **option_keys,
            },
        }

    @staticmethod
    def _node(form_definition: dict[str, Any]) -> ActivityNode:
        return ActivityNode("form1", "form_prompt", {"form_definition": form_definition}, name="Form")

    @pytest.mark.asyncio
    async def test_dropdown_options_materialized_from_namespace(self) -> None:
        resolver = NamespaceResolver()
        resolver.set_namespace(
            "scan",
            {"output": {"choices": [{"display_label": "A", "value": "a"}, {"display_label": "B", "value": "b"}]}},
        )
        wf = _make_workflow(resolver=resolver)
        graph = _build_form_prompt_graph()
        node = self._node({"fields": [self._dynamic_field("dropdown", "choice", "${scan.output.choices}")]})
        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            resolved = wf._resolve_node_parameters(node)
            args = await wf._prepare_form_prompt_input(node, graph, resolved)

        assert args["form_definition"]["fields"][0]["options"] == {
            "source": "dynamic_resolved",
            "values": [
                {"display_label": "A", "value": "a"},
                {"display_label": "B", "value": "b"},
            ],
        }

    @pytest.mark.asyncio
    async def test_multi_select_options_materialized(self) -> None:
        resolver = NamespaceResolver()
        resolver.set_namespace(
            "scan",
            {"output": {"choices": [{"display_label": "A", "value": "a"}, {"display_label": "B", "value": "b"}]}},
        )
        wf = _make_workflow(resolver=resolver)
        graph = _build_form_prompt_graph()
        node = self._node({"fields": [self._dynamic_field("multi_select", "choices", "${scan.output.choices}")]})

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity",
            AsyncMock(return_value={"user_ids": [], "group_ids": []}),
        ):
            args = await wf._prepare_form_prompt_input(node, graph, wf._resolve_node_parameters(node))

        assert args["form_definition"]["fields"][0]["options"]["source"] == "dynamic_resolved"

    @pytest.mark.asyncio
    async def test_types_preserved_end_to_end(self) -> None:
        resolver = NamespaceResolver()
        resolver.set_namespace(
            "scan",
            {
                "output": {
                    "choices": [
                        {"display_label": "One", "value": 1},
                        {"display_label": "Two", "value": 2},
                        {"display_label": "Three", "value": 3},
                    ]
                }
            },
        )
        wf = _make_workflow(resolver=resolver)
        graph = _build_form_prompt_graph()
        node = self._node({"fields": [self._dynamic_field("dropdown", "choice", "${scan.output.choices}")]})

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity",
            AsyncMock(return_value={"user_ids": [], "group_ids": []}),
        ):
            args = await wf._prepare_form_prompt_input(node, graph, wf._resolve_node_parameters(node))

        values = args["form_definition"]["fields"][0]["options"]["values"]
        assert [value["value"] for value in values] == [1, 2, 3]
        assert all(type(value["value"]) is int for value in values)
        json.dumps(args["form_definition"])

    @pytest.mark.asyncio
    async def test_record_options_materialized_with_configured_keys(self) -> None:
        resolver = NamespaceResolver()
        resolver.set_namespace("scan", {"output": {"choices": [{"name": "US", "id": "us"}]}})
        wf = _make_workflow(resolver=resolver)
        graph = _build_form_prompt_graph()
        node = self._node(
            {
                "fields": [
                    self._dynamic_field(
                        "dropdown",
                        "region",
                        "${scan.output.choices}",
                        label_key="name",
                        value_key="id",
                    )
                ]
            }
        )

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity",
            AsyncMock(return_value={"user_ids": [], "group_ids": []}),
        ):
            args = await wf._prepare_form_prompt_input(node, graph, wf._resolve_node_parameters(node))

        assert args["form_definition"]["fields"][0]["options"]["values"] == [{"display_label": "US", "value": "us"}]

    @pytest.mark.asyncio
    async def test_static_options_unchanged(self) -> None:
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        form_definition = {
            "fields": [
                {
                    "type": "dropdown",
                    "value_name": "region",
                    "label": "Region",
                    "options": {"source": "static", "values": [{"display_label": "US", "value": "us"}]},
                }
            ]
        }
        node = self._node(form_definition)

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity",
            AsyncMock(return_value={"user_ids": [], "group_ids": []}),
        ):
            args = await wf._prepare_form_prompt_input(node, graph, node.parameters)

        assert args["form_definition"] == form_definition

    @pytest.mark.asyncio
    async def test_mixed_static_and_dynamic_fields(self) -> None:
        resolver = NamespaceResolver()
        resolver.set_namespace("scan", {"output": {"choices": [{"display_label": "US", "value": "us"}]}})
        wf = _make_workflow(resolver=resolver)
        graph = _build_form_prompt_graph()
        static_field = {
            "type": "dropdown",
            "value_name": "static_region",
            "label": "Static region",
            "options": {"source": "static", "values": [{"display_label": "EU", "value": "eu"}]},
        }
        node = self._node(
            {
                "fields": [
                    static_field,
                    self._dynamic_field("multi_select", "regions", "${scan.output.choices}"),
                ]
            }
        )

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity",
            AsyncMock(return_value={"user_ids": [], "group_ids": []}),
        ):
            args = await wf._prepare_form_prompt_input(node, graph, wf._resolve_node_parameters(node))

        fields = args["form_definition"]["fields"]
        assert fields[0] == static_field
        assert fields[1]["options"]["source"] == "dynamic_resolved"

    @pytest.mark.asyncio
    async def test_two_dynamic_fields_from_different_nodes(self) -> None:
        resolver = NamespaceResolver()
        resolver.set_namespace("scan", {"output": {"choices": [{"display_label": "US", "value": "us"}]}})
        resolver.set_namespace("teams", {"output": {"choices": [{"display_label": "Platform", "value": "platform"}]}})
        wf = _make_workflow(resolver=resolver)
        graph = _build_form_prompt_graph()
        node = self._node(
            {
                "fields": [
                    self._dynamic_field("dropdown", "region", "${scan.output.choices}"),
                    self._dynamic_field("multi_select", "team", "${teams.output.choices}"),
                ]
            }
        )

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity",
            AsyncMock(return_value={"user_ids": [], "group_ids": []}),
        ):
            args = await wf._prepare_form_prompt_input(node, graph, wf._resolve_node_parameters(node))

        fields = args["form_definition"]["fields"]
        assert fields[0]["options"]["values"][0]["value"] == "us"
        assert fields[1]["options"]["values"][0]["value"] == "platform"

    @pytest.mark.asyncio
    @pytest.mark.parametrize("upstream", ["not-a-list", [], [1, 2]])
    async def test_malformed_upstream_fails_before_any_activity(self, upstream: object) -> None:
        resolver = NamespaceResolver()
        resolver.set_namespace("scan", {"output": {"choices": upstream}})
        wf = _make_workflow(resolver=resolver)
        graph = _build_form_prompt_graph()
        node = self._node({"fields": [self._dynamic_field("dropdown", "region", "${scan.output.choices}")]})
        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
            pytest.raises(SafeValueError, match="region"),
        ):
            await wf._prepare_form_prompt_input(node, graph, wf._resolve_node_parameters(node))

        mock_execute.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_default_not_in_resolved_list_fails_before_activity(self) -> None:
        resolver = NamespaceResolver()
        resolver.set_namespace("scan", {"output": {"choices": [{"display_label": "US", "value": "us"}]}})
        wf = _make_workflow(resolver=resolver)
        graph = _build_form_prompt_graph()
        node = self._node(
            {
                "fields": [
                    {
                        **self._dynamic_field("dropdown", "region", "${scan.output.choices}"),
                        "default": "emea",
                    }
                ]
            }
        )
        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
            pytest.raises(SafeValueError, match="default value 'emea'"),
        ):
            await wf._prepare_form_prompt_input(node, graph, wf._resolve_node_parameters(node))

        mock_execute.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_node_parameters_not_mutated(self) -> None:
        resolver = NamespaceResolver()
        resolver.set_namespace("scan", {"output": {"choices": [{"display_label": "US", "value": "us"}]}})
        wf = _make_workflow(resolver=resolver)
        graph = _build_form_prompt_graph()
        node = self._node({"fields": [self._dynamic_field("dropdown", "region", "${scan.output.choices}")]})
        before = copy.deepcopy(node.parameters)

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity",
            AsyncMock(return_value={"user_ids": [], "group_ids": []}),
        ):
            await wf._prepare_form_prompt_input(node, graph, wf._resolve_node_parameters(node))

        assert node.parameters == before

    @pytest.mark.asyncio
    async def test_missing_namespace_fails_at_resolution(self) -> None:
        wf = _make_workflow()
        node = self._node({"fields": [self._dynamic_field("dropdown", "region", "${nope.output.choices}")]})

        with pytest.raises(KeyError, match='Step "nope" was not found'):
            wf._resolve_node_parameters(node)


class TestMalformedOptionsContinueOnFailure:
    """Malformed options use the existing form-prompt fallback failure path."""

    @pytest.mark.asyncio
    async def test_malformed_options_with_cof_routes_to_fallback(self) -> None:
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        node = ActivityNode("form1", "form_prompt", {"fallback_decision": "fallback"}, name="Form")
        error = SafeValueError("Dynamic options for field 'region' expected a list")
        wf.node_inputs[node.id] = node.parameters

        wf._handle_node_failure(node.id, error, graph, continue_on_failure=True)
        with patch.object(wf, "_schedule_successors", AsyncMock()):
            await wf._handle_continued_failure(node.id, node, graph, {})

        assert wf.node_control_data[node.id] == {"next_port": "fallback"}
        assert "region" in wf.failed_nodes[node.id]
        assert "region" in wf.resolver.get_namespace(node.id)["error"]


class TestExecuteFormPromptNode:
    """Tests for _execute_form_prompt_node method."""

    @pytest.mark.asyncio
    async def test_unresolved_responders_error_is_recorded_and_cof_routes_to_fallback(self) -> None:
        """The safe resolver error becomes node details and follows the COF fallback route."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        config = {
            "responder_users": ["missing-user"],
            "responder_groups": ["missing-group"],
            "fallback_decision": "fallback",
        }
        node = ActivityNode("form1", "form_prompt", config, name="Restricted form")
        wf.node_inputs[node.id] = config
        mock_execute = AsyncMock(return_value={"user_ids": [], "group_ids": []})

        with (
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity",
                mock_execute,
            ),
            pytest.raises(SafeValueError) as error,
        ):
            await wf._execute_form_prompt_node(node, graph, config)

        assert mock_execute.await_count == 1
        wf._handle_node_failure(node.id, error.value, graph, continue_on_failure=True)
        with patch.object(wf, "_schedule_successors", AsyncMock()):
            await wf._handle_continued_failure(node.id, node, graph, {})

        assert (
            wf.failed_nodes[node.id]
            == "This form can't be completed because none of its configured responders could be resolved."
        )
        assert wf.resolver.get_namespace(node.id)["error"] == wf.failed_nodes[node.id]
        assert wf.node_control_data[node.id] == {"next_port": "fallback"}

    @pytest.mark.asyncio
    async def test_successful_submission_returns_submitted_outcome(self) -> None:
        """Successful form submission returns outcome=submitted and routes to submitted port."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        node = ActivityNode("form1", "form_prompt", {}, name="Form")
        responded_by = str(uuid4())
        prompt_id = str(uuid4())

        mock_prep_args = AsyncMock(return_value={})
        mock_execute = AsyncMock(
            return_value={
                "output": {
                    "outcome": "submitted",
                    "response_data": {"email": "user@example.com"},
                    "responded_by": responded_by,
                    "responded_at": None,
                    "prompt_id": prompt_id,
                }
            }
        )

        with (
            patch.object(wf, "_prepare_form_prompt_input", mock_prep_args),
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
        ):
            result = await wf._execute_form_prompt_node(node, graph, {})

        assert result["output"] == {
            "status": "completed",
            "outcome": "submitted",
            "response_data": {"email": "user@example.com"},
            "responded_by": responded_by,
            "prompt_id": prompt_id,
        }
        assert result["control"]["next_port"] == "submitted"

    @pytest.mark.asyncio
    async def test_empty_outputs_suppresses_result_but_preserves_routing(self) -> None:
        """An empty output mapping suppresses fields without changing submitted routing."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        node = ActivityNode("form1", "form_prompt", {}, name="Form", outputs={})

        mock_prep_args = AsyncMock(return_value={})
        mock_execute = AsyncMock(
            return_value={
                "output": {
                    "outcome": "submitted",
                    "response_data": {"email": "user@example.com"},
                    "responded_by": "user-1",
                }
            }
        )

        with (
            patch.object(wf, "_prepare_form_prompt_input", mock_prep_args),
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
        ):
            result = await wf._execute_form_prompt_node(node, graph, {})

        assert result["output"] == {}
        assert result["control"]["next_port"] == "submitted"

    @pytest.mark.asyncio
    async def test_outputs_select_and_rename_result_fields(self) -> None:
        """An explicit output mapping returns only the selected, renamed fields."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        node = ActivityNode(
            "form1",
            "form_prompt",
            {},
            name="Form",
            outputs={"email": "${result.response_data.email}", "who": "${result.responded_by}"},
        )

        mock_prep_args = AsyncMock(return_value={})
        mock_execute = AsyncMock(
            return_value={
                "output": {
                    "outcome": "submitted",
                    "response_data": {"email": "user@example.com", "phone": "555-0100"},
                    "responded_by": "user-1",
                    "prompt_id": "prompt-1",
                }
            }
        )

        with (
            patch.object(wf, "_prepare_form_prompt_input", mock_prep_args),
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
        ):
            result = await wf._execute_form_prompt_node(node, graph, {})

        assert result["output"] == {"email": "user@example.com", "who": "user-1"}
        assert result["control"]["next_port"] == "submitted"

    @pytest.mark.asyncio
    async def test_invalid_output_mapping_raises_non_retryable_application_error(self) -> None:
        """A mapping that references a missing field uses the standard Temporal error contract."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        node = ActivityNode(
            "form1",
            "form_prompt",
            {},
            name="Form",
            outputs={"missing": "${result.does_not_exist}"},
        )

        mock_prep_args = AsyncMock(return_value={})
        mock_execute = AsyncMock(return_value={"output": {"outcome": "submitted"}})

        with (
            patch.object(wf, "_prepare_form_prompt_input", mock_prep_args),
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
            pytest.raises(ApplicationError) as error,
        ):
            await wf._execute_form_prompt_node(node, graph, {})

        assert error.value.type == "OutputMappingError"
        assert error.value.non_retryable is True

    @pytest.mark.asyncio
    async def test_invalid_outcome_error_contains_mapped_output(self) -> None:
        """Invalid outcomes attach the mapped result to the application error details."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        node = ActivityNode(
            "form1",
            "form_prompt",
            {},
            name="Form",
            outputs={"answer": "${result.response_data.answer}"},
        )

        mock_prep_args = AsyncMock(return_value={})
        mock_execute = AsyncMock(
            return_value={
                "output": {
                    "outcome": "invalid_status",
                    "response_data": {"answer": "42", "extra": "hidden"},
                }
            }
        )

        with (
            patch.object(wf, "_prepare_form_prompt_input", mock_prep_args),
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
            pytest.raises(ApplicationError) as error,
        ):
            await wf._execute_form_prompt_node(node, graph, {})

        assert error.value.type == "InvalidFormPromptOutcomeError"
        assert error.value.details[0] == {"output": {"answer": "42"}}

    @pytest.mark.asyncio
    async def test_timeout_propagates_to_orchestrator(self) -> None:
        """Timeout exceptions propagate to orchestrator for COF handling."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        node = ActivityNode("form1", "form_prompt", {}, name="Form")

        mock_prep_args = AsyncMock(return_value={})

        # Create a real ActivityError with a mocked cause property
        timeout_error = TemporalTimeoutError("Activity timed out", type=None, last_heartbeat_details=[])
        activity_error = ActivityError(
            "Timeout",
            scheduled_event_id=1,
            started_event_id=2,
            identity="test",
            activity_type="form_prompt",
            activity_id="form1",
            retry_state=None,
        )
        # Mock the cause property to return our timeout error
        type(activity_error).cause = PropertyMock(return_value=timeout_error)  # type: ignore[method-assign]

        mock_execute = AsyncMock(side_effect=activity_error)

        with (
            patch.object(wf, "_prepare_form_prompt_input", mock_prep_args),
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
            pytest.raises(ActivityError),
        ):
            await wf._execute_form_prompt_node(node, graph, {})

    @pytest.mark.asyncio
    async def test_invalid_outcome_raises(self) -> None:
        """Invalid outcome raises ApplicationError."""
        wf = _make_workflow()
        graph = _build_form_prompt_graph()
        node = ActivityNode("form1", "form_prompt", {}, name="Form")

        mock_prep_args = AsyncMock(return_value={})
        mock_execute = AsyncMock(
            return_value={
                "output": {
                    "outcome": "invalid_status",
                    "response_data": None,
                }
            }
        )

        with (
            patch.object(wf, "_prepare_form_prompt_input", mock_prep_args),
            patch(
                "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
            ),
            pytest.raises(ApplicationError, match="Invalid form prompt outcome"),
        ):
            await wf._execute_form_prompt_node(node, graph, {})


class TestFormPromptCleanupMethods:
    """Tests for cleanup and lifecycle methods."""

    @pytest.mark.asyncio
    async def test_expire_form_prompts_calls_activity(self) -> None:
        """_expire_form_prompts calls the expire activity with correct args."""
        wf = _make_workflow()
        mock_execute = AsyncMock()

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            await wf._expire_form_prompts("form1", activity_id="expire_form1")

        mock_execute.assert_called_once()
        call_kwargs = mock_execute.call_args.kwargs
        assert call_kwargs["args"] == ["exec-123", "form1"]

    @pytest.mark.asyncio
    async def test_cancel_form_prompts_calls_activity(self) -> None:
        """_cancel_form_prompts calls the cancel activity."""
        wf = _make_workflow()
        mock_execute = AsyncMock()

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_activity", mock_execute
        ):
            await wf._cancel_form_prompts()

        mock_execute.assert_called_once()
        call_kwargs = mock_execute.call_args.kwargs
        assert call_kwargs["args"] == ["exec-123"]

    @pytest.mark.asyncio
    async def test_fail_detached_form_prompt_activity_calls_local_activity(self) -> None:
        """_fail_detached_form_prompt_activity calls the fail activity with correct args."""
        wf = _make_workflow()
        mock_execute = AsyncMock()

        with patch(
            "syntara.workflow_runtime.engines.temporal.form_prompt_mixin.workflow.execute_local_activity", mock_execute
        ):
            await wf._fail_detached_form_prompt_activity("form1")

        mock_execute.assert_called_once()
        call_args = mock_execute.call_args.kwargs["args"]
        assert call_args == ["test-wf-id", "test-run-id", "form1"]

    @pytest.mark.asyncio
    async def test_expire_remaining_form_prompts_expires_and_fails_detached(self) -> None:
        """_expire_remaining_form_prompts expires all and fails detached activities."""
        wf = _make_workflow()
        wf._detached_nodes = {"form1", "form2"}

        backend = InMemoryGraphBackend()
        backend.add_node("form1", {"id": "form1", "type": "form_prompt", "parameters": {}})
        backend.add_node("form2", {"id": "form2", "type": "form_prompt", "parameters": {}})
        graph = WorkflowGraph(backend)

        mock_expire = AsyncMock()
        mock_fail = AsyncMock()

        with (
            patch.object(wf, "_expire_form_prompts", mock_expire),
            patch.object(wf, "_fail_detached_form_prompt_activity", mock_fail),
        ):
            await wf._expire_remaining_form_prompts(graph)

        # Should expire all prompts for execution
        mock_expire.assert_called_once()
        call_kwargs = mock_expire.call_args.kwargs
        assert call_kwargs["node_id"] is None

        # Should fail both detached activities
        assert mock_fail.call_count == 2


class TestLoopActivityHistoryKeys:
    """Loop-body approval/form_prompt I/O is also recorded under the suffixed Temporal activity ID.

    The activity sync monitor queries get_activity_input/get_activity_output by the
    Temporal activity ID (``{node_id}_iter_{n}`` inside loops), so history recorded only
    under the canvas ID leaves the Parameters/Output panes empty for those iterations.
    """

    @staticmethod
    def _loop_workflow(node_id: str, current_index: int) -> OrchestratorWorkflow:
        wf = _make_workflow()
        wf.loop_body_map[node_id] = "loop"
        wf.node_control_data["loop"] = {"current_index": current_index}
        return wf

    @pytest.mark.parametrize("node_type", ["form_prompt", "approval"])
    def test_history_activity_id_is_suffixed_inside_loop(self, node_type: str) -> None:
        wf = self._loop_workflow("node1", 2)
        node = ActivityNode(node_id="node1", node_type=node_type, parameters={})
        assert wf._history_activity_id(node) == "node1_iter_2"

    @pytest.mark.parametrize("node_type", ["form_prompt", "approval"])
    def test_history_activity_id_is_none_outside_loop(self, node_type: str) -> None:
        wf = _make_workflow()
        node = ActivityNode(node_id="node1", node_type=node_type, parameters={})
        assert wf._history_activity_id(node) is None

    def test_history_activity_id_is_none_for_other_node_types_in_loop(self) -> None:
        wf = self._loop_workflow("node1", 2)
        node = ActivityNode(node_id="node1", node_type="script", parameters={})
        assert wf._history_activity_id(node) is None

    @pytest.mark.asyncio
    async def test_execute_node_records_input_under_suffixed_id(self) -> None:
        wf = self._loop_workflow("form1", 1)
        node = ActivityNode(node_id="form1", node_type="form_prompt", parameters={})
        resolved = {"name": "Loop Form"}
        with (
            patch.object(wf, "_resolve_node_parameters", return_value=resolved),
            patch.object(wf, "_dispatch_node", new=AsyncMock(return_value={"response_data": {}})),
            patch.object(wf, "_process_node_result", return_value={}),
        ):
            await wf._execute_node(node=node, graph=MagicMock())

        assert wf.activity_input_history["form1"] == [resolved]
        assert wf.activity_input_history["form1_iter_1"] == [resolved]
        assert wf.get_activity_input("form1_iter_1") == resolved

    @pytest.mark.asyncio
    async def test_completed_task_records_output_under_suffixed_id(self) -> None:
        wf = self._loop_workflow("form1", 1)
        node = ActivityNode(node_id="form1", node_type="form_prompt", parameters={})
        graph = MagicMock()
        graph.get_node.return_value = node
        output = {"outcome": "submitted", "response_data": {"note": "hi"}}

        async def _done() -> dict[str, Any]:
            return output

        task = asyncio.ensure_future(_done())
        await task
        with (
            patch.object(wf, "_schedule_successors", new=AsyncMock()),
            patch.object(wf, "_cancel_skipped_pending_tasks"),
        ):
            await wf._process_completed_task(task, {"form1": task}, graph)

        expected = {**output, "status": "completed"}
        assert wf.activity_output_history["form1_iter_1"] == [expected]
        assert wf.get_activity_output("form1_iter_1") == expected

    def test_failure_history_records_output_under_suffixed_id(self) -> None:
        wf = self._loop_workflow("form1", 0)
        node = ActivityNode(node_id="form1", node_type="form_prompt", parameters={})
        graph = MagicMock()
        graph.get_node.return_value = node
        entry = {"status": "failed", "error": "expired"}

        wf._record_failure_history("form1", entry, graph)

        assert wf.activity_output_history["form1"] == [entry]
        assert wf.activity_output_history["form1_iter_0"] == [entry]
