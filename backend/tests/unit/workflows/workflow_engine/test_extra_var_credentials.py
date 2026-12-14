"""Engine tests for credential-backed extra_vars on AAP nodes.

Pins the runtime contract for the extra_var_credentials binding:
- recorded activity input shows the bound variables redacted, never the value
- the resolved secret travels in the encrypted side channel
  ``_resolved_extra_var_credentials`` and is registered for value-based
  scrubbing
- bound variables keep the credential as their single source
- unbound extra_vars literals stay literal (existing documented behavior
  for ordinary variables)
"""

from collections.abc import Generator
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from temporalio.exceptions import ApplicationError

from syntara.workflow_core.graph import ActivityNode, WorkflowGraph
from syntara.workflow_core.graph_backend import InMemoryGraphBackend
from syntara.workflow_core.utils.credential_scrubber import REDACTED
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from tests.unit.workflows.workflow_engine.conftest import init_workflow_runtime

TEST_CRED_UUID = "550e8400-e29b-41d4-a716-446655440001"
SURVEY_ANSWER = "s3cret-survey-answer"
NODE_ID = "aap_job_step"


@pytest.fixture
def workflow_mock() -> Generator[MagicMock, None, None]:
    """Provide a mocked Temporal workflow module for engine-direct calls."""
    mock_logger = MagicMock()
    with (
        patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow") as mock_wf,
        patch("syntara.workflow_runtime.engines.temporal.converge_mixin.workflow", mock_wf),
    ):
        mock_wf.logger = mock_logger
        mock_wf.execute_activity = AsyncMock()
        yield mock_wf


def _make_workflow() -> OrchestratorWorkflow:
    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.skipped_nodes = set()
    wf.failed_nodes = {}
    wf.node_inputs = {}
    wf.node_control_data = {}
    wf.loop_state = {}
    wf.loop_body_map = {}
    wf.loop_iteration_results = {}
    wf._timeout_tasks = {}
    wf._timed_out_converge_nodes = set()
    wf._detached_nodes = set()
    wf._cof_failed_nodes = set()
    wf._converge_branch_nodes = {}
    wf._has_unhandled_failure = False
    wf._cancelled_node = None
    wf._secret_values = set()
    wf._project_id = "project-uuid"
    wf.pre_resolved_outputs = {}
    wf.stop_after_nodes = set()
    wf.execution_id = "exec-test"
    wf.resolver = MagicMock()
    wf._runtime_settings = MagicMock()
    init_workflow_runtime(wf)
    return wf


def _aap_node(parameters: dict[str, object]) -> ActivityNode:
    backend = InMemoryGraphBackend()
    backend.add_node(NODE_ID, {"id": NODE_ID, "type": "aap_job_template", "parameters": parameters})
    backend.add_edge("trigger", NODE_ID, None)
    return WorkflowGraph(backend).get_node(NODE_ID)


def _resolution_side_effect(answers: dict[str, dict[str, object]], workflow_mock: MagicMock) -> None:
    """Route resolve_workflow_credentials calls by credential map key shape."""
    from syntara.workflow_runtime.engines.temporal.activities.credential_resolution_activity import (
        resolve_workflow_credentials,
    )

    async def _route(
        activity_fn: object,
        args: list[dict[str, str] | str] | None = None,
        **_kwargs: object,
    ) -> dict[str, object]:
        if activity_fn is not resolve_workflow_credentials or args is None or not args:
            return {}
        credential_map = args[0] if isinstance(args[0], dict) else {}
        result: dict[str, object] = {}
        for key in credential_map:
            if key in answers:
                result[key] = answers[key]
            else:
                result[key] = {
                    "credential_id": credential_map[key],
                    "credential_type_name": "Ansible Automation Platform",
                    "extra_vars": {},
                    "env": {},
                    "file": {},
                    "_secret_values": [],
                }
        return result

    workflow_mock.execute_activity.side_effect = _route


def _secret_value_resolution(credential_id: str, value: str, *, type_name: str = "Secret Value") -> dict[str, object]:
    return {
        "credential_id": credential_id,
        "credential_type_name": type_name,
        "extra_vars": {"secret_value": value},
        "env": {},
        "file": {},
        "_secret_values": [value],
    }


class TestRecordInputHistory:
    """_record_input_history keeps bound variables redacted in recorded copies."""

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("workflow_mock")
    async def test_bound_variable_recorded_redacted(self) -> None:
        wf = _make_workflow()
        node = _aap_node({"job_template_id": 8, "extra_var_credentials": {"var2": TEST_CRED_UUID}})
        extra_vars: dict[str, object] = {"other": "plain"}
        resolved: dict[str, object] = {
            "job_template_id": 8,
            "extra_vars": extra_vars,
            "extra_var_credentials": {"var2": TEST_CRED_UUID},
        }

        wf._record_input_history(node, resolved)

        recorded = wf.node_inputs[NODE_ID]
        assert recorded["extra_vars"]["var2"] == REDACTED
        assert recorded["extra_vars"]["other"] == "plain"
        assert wf.activity_input_history[NODE_ID][-1]["extra_vars"]["var2"] == REDACTED
        # The live dict is not mutated: the real value does not belong to state.
        assert "var2" not in extra_vars

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("workflow_mock")
    async def test_unbound_literal_extra_vars_stay_literal(self) -> None:
        wf = _make_workflow()
        node = _aap_node({"job_template_id": 8})
        resolved: dict[str, object] = {"job_template_id": 8, "extra_vars": {"var2": "literal-answer"}}

        wf._record_input_history(node, resolved)

        assert wf.node_inputs[NODE_ID]["extra_vars"]["var2"] == "literal-answer"

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("workflow_mock")
    async def test_override_literal_for_bound_variable_is_masked(self) -> None:
        """A retry override literal for a bound key never reaches the record."""
        wf = _make_workflow()
        node = _aap_node({"job_template_id": 8, "extra_var_credentials": {"var2": TEST_CRED_UUID}})
        # An input override can re-add a literal for the bound key. The record
        # must still show the redaction marker for it.
        resolved: dict[str, object] = {
            "job_template_id": 8,
            "extra_vars": {"var2": "override-literal"},
            "extra_var_credentials": {"var2": TEST_CRED_UUID},
        }

        wf._record_input_history(node, resolved)

        assert wf.node_inputs[NODE_ID]["extra_vars"]["var2"] == REDACTED


class TestResolveExtraVarCredentials:
    """Binding resolution delivers the secret through the encrypted side channel."""

    @pytest.mark.asyncio
    async def test_resolved_value_lands_in_side_channel(self, workflow_mock: MagicMock) -> None:
        wf = _make_workflow()
        node = _aap_node({"job_template_id": 8})
        extra_vars: dict[str, object] = {"other": "plain"}
        resolved: dict[str, object] = {
            "job_template_id": 8,
            "extra_vars": extra_vars,
            "extra_var_credentials": {"var2": TEST_CRED_UUID},
        }
        request_key = f"{NODE_ID}::extra_var::var2"
        answers = {request_key: _secret_value_resolution(TEST_CRED_UUID, SURVEY_ANSWER)}
        _resolution_side_effect(answers, workflow_mock)

        await wf._resolve_and_inject_credentials(node, resolved)

        side_channel = resolved["_resolved_extra_var_credentials"]
        assert isinstance(side_channel, dict)
        assert side_channel["var2"] == SURVEY_ANSWER
        assert SURVEY_ANSWER in wf._secret_values
        # extra_vars itself is never the carrier of the secret.
        assert "var2" not in extra_vars

    @pytest.mark.asyncio
    async def test_non_secret_value_credential_type_rejected(self, workflow_mock: MagicMock) -> None:
        wf = _make_workflow()
        node = _aap_node({"job_template_id": 8})
        resolved: dict[str, object] = {
            "job_template_id": 8,
            "extra_vars": {},
            "extra_var_credentials": {"var2": TEST_CRED_UUID},
        }
        request_key = f"{NODE_ID}::extra_var::var2"
        answers = {request_key: _secret_value_resolution(TEST_CRED_UUID, SURVEY_ANSWER, type_name="HTTP Bearer Token")}
        _resolution_side_effect(answers, workflow_mock)

        with pytest.raises(ApplicationError) as exc_info:
            await wf._resolve_and_inject_credentials(node, resolved)

        assert exc_info.value.non_retryable is True
        assert "_resolved_extra_var_credentials" not in resolved

    @pytest.mark.asyncio
    async def test_empty_resolved_value_rejected(self, workflow_mock: MagicMock) -> None:
        wf = _make_workflow()
        node = _aap_node({"job_template_id": 8})
        resolved: dict[str, object] = {
            "job_template_id": 8,
            "extra_vars": {},
            "extra_var_credentials": {"var2": TEST_CRED_UUID},
        }
        resolution = _secret_value_resolution(TEST_CRED_UUID, "")
        request_key = f"{NODE_ID}::extra_var::var2"
        _resolution_side_effect({request_key: resolution}, workflow_mock)

        with pytest.raises(ApplicationError) as exc_info:
            await wf._resolve_and_inject_credentials(node, resolved)

        assert exc_info.value.non_retryable is True

    @pytest.mark.asyncio
    async def test_node_without_bindings_makes_no_resolution_calls(self, workflow_mock: MagicMock) -> None:
        wf = _make_workflow()
        node = _aap_node({"job_template_id": 8})
        resolved: dict[str, object] = {"job_template_id": 8, "extra_vars": {"var2": "literal"}}

        await wf._resolve_and_inject_credentials(node, resolved)

        workflow_mock.execute_activity.assert_not_awaited()
        assert "_resolved_extra_var_credentials" not in resolved


class TestActivityInputQuery:
    """get_activity_input must never expose bound variable values."""

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("workflow_mock")
    async def test_query_returns_redacted_bound_variable(self) -> None:
        wf = _make_workflow()
        node = _aap_node({"job_template_id": 8, "extra_var_credentials": {"var2": TEST_CRED_UUID}})
        resolved: dict[str, object] = {
            "job_template_id": 8,
            "extra_vars": {"other": "plain"},
            "extra_var_credentials": {"var2": TEST_CRED_UUID},
        }
        wf._record_input_history(node, resolved)
        wf._secret_values.add(SURVEY_ANSWER)

        data = wf.get_activity_input(NODE_ID)

        assert data is not None
        assert data["extra_vars"]["var2"] == REDACTED
        assert data["extra_vars"]["other"] == "plain"


class TestPostExecutionScrub:
    """The side channel leaves workflow state when the activity finishes."""

    def test_scrub_activity_credentials_pops_side_channel(self) -> None:
        resolved: dict[str, object] = {
            "job_template_id": 8,
            "extra_vars": {"other": "plain"},
            "_resolved_extra_var_credentials": {"var2": SURVEY_ANSWER},
        }

        OrchestratorWorkflow._scrub_activity_credentials(resolved)

        assert "_resolved_extra_var_credentials" not in resolved


class TestEffectiveBindingMap:
    """Masking follows the resolved parameters, not the stored definition."""

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("workflow_mock")
    async def test_binding_added_by_override_only_in_resolved_dict_is_masked(self) -> None:
        wf = _make_workflow()
        # The node definition has no binding; an input override put one there.
        node = _aap_node({"job_template_id": 8})
        extra_vars: dict[str, object] = {"other": "plain"}
        resolved: dict[str, object] = {
            "job_template_id": 8,
            "extra_vars": extra_vars,
            "extra_var_credentials": {"var2": TEST_CRED_UUID},
        }

        wf._record_input_history(node, resolved)

        assert wf.node_inputs[NODE_ID]["extra_vars"]["var2"] == REDACTED

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("workflow_mock")
    async def test_definition_only_binding_masked_when_resolved_dict_lacks_it(self) -> None:
        wf = _make_workflow()
        node = _aap_node({"job_template_id": 8, "extra_var_credentials": {"var2": TEST_CRED_UUID}})
        resolved: dict[str, object] = {"job_template_id": 8, "extra_vars": {}}

        wf._record_input_history(node, resolved)

        # No effective binding map at record time: nothing to mask, no crash.
        assert wf.node_inputs[NODE_ID]["extra_vars"] == {}


class TestLoopOccurrenceAliases:
    """Loop iteration copies are masked and independent of the canvas copy."""

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("workflow_mock")
    async def test_alias_input_copy_is_masked(self) -> None:
        from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import (
            loop_body_temporal_activity_id,
        )

        wf = _make_workflow()
        wf.loop_body_map = {NODE_ID: "loop_1"}
        node = _aap_node({"job_template_id": 8, "extra_var_credentials": {"var2": TEST_CRED_UUID}})
        extra_vars: dict[str, object] = {"other": "plain"}
        resolved: dict[str, object] = {
            "job_template_id": 8,
            "extra_vars": extra_vars,
            "extra_var_credentials": {"var2": TEST_CRED_UUID},
        }

        wf._record_input_history(node, resolved)

        alias_id = loop_body_temporal_activity_id(NODE_ID, wf.loop_body_map, wf.node_control_data)
        assert alias_id != NODE_ID
        alias_input = wf.node_inputs[alias_id]
        assert alias_input is not None
        assert alias_input["extra_vars"]["var2"] == REDACTED
        # The alias holds an independent copy of the masked record.
        recorded = wf.node_inputs[NODE_ID]
        assert isinstance(recorded, dict)
        assert isinstance(alias_input, dict)
        assert alias_input is not recorded
