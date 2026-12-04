"""Integration test for Sub-workflow Reference Mode parent→child→parent lifecycle.

Proves the full Temporal lifecycle through a real WorkflowEnvironment:
parent starts, dispatches a sub_workflow node, which calls the setup activity
(with mocked DB), starts a child OrchestratorWorkflow via execute_child_workflow,
the child runs subworkflow_trigger → script, completes, and the parent receives
the child result and completes.

Also proves downstream parent nodes can consume SubWorkflowOutput fields via
the normal template resolver.

AAP-91286 coverage map:
- Synchronous invocation, separate child identity, and lineage:
  ``TestSubWorkflowLifecycle``.
- Static/expression input mapping, nested/nullable/omitted public outputs, and
  downstream consumption: ``TestSubWorkflowDownstreamOutputConsumption``.
- Published-version selection, draft exclusion, and an in-flight child retaining
  its resolved definition: ``TestSubWorkflowPublishedVersionLifecycle`` plus the
  real-database setup-resolution tests in ``test_sub_workflow_version_resolution.py``.
- Child failure, continue-on-failure, cancellation, and no Sub-workflow retry:
  ``TestSubWorkflowChildFailure`` and ``TestSubWorkflowCancellation``.
- Parent-side child-execution timeout and child activity timeout:
  ``TestSubWorkflowTimeouts``.
- Retryable child activities retry within one child execution:
  ``test_child_activity_retry_does_not_retry_subworkflow_invocation``.
- Parent/child history lookup and status/lineage visibility:
  ``test_list_child_executions.py`` and ``test_finalize_sub_workflow_status.py``.
"""

from __future__ import annotations

import asyncio
import contextlib
from copy import deepcopy
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any
from uuid import uuid4, uuid5

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Callable, Sequence

import pytest
from temporalio import activity
from temporalio.api.enums.v1 import EventType
from temporalio.client import WorkflowFailureError, WorkflowHandle
from temporalio.exceptions import ApplicationError
from temporalio.exceptions import CancelledError as TemporalCancelledError
from temporalio.worker import Worker

from syntara.workflows.workflow_engine.activities.loop import loop
from syntara.workflows.workflow_engine.activities.manual_trigger import manual_trigger
from syntara.workflows.workflow_engine.activities.runtime_settings_activity import (
    fetch_workflow_runtime_settings,
)
from syntara.workflows.workflow_engine.activities.script_activity import (
    execute_script_activity,
)
from syntara.workflows.workflow_engine.activities.sub_workflow_setup_activity import (
    _SUB_WORKFLOW_NAMESPACE,
    SubWorkflowSetupActivity,
)
from syntara.workflows.workflow_engine.activities.subworkflow_trigger import (
    subworkflow_trigger,
)
from syntara.workflows.workflow_engine.dynamic_workflow import OrchestratorWorkflow
from syntara.workflows.workflow_engine.models.workflow_definition import ActivityName, SubWorkflowOutput
from syntara.workflows.workflow_engine.services.temporal_execution_service import (
    TemporalExecutionService,
)

_CHILD_WF_ID = uuid4()
_CHILD_VERSION_ID = uuid4()
_CHILD_PROJECT_ID = uuid4()
_PARENT_WORKFLOW_ID = uuid4()
_CHILD_CREATED_BY = uuid4()
_PARENT_EXECUTION_ID = str(uuid4())
_PARENT_USER_ID = str(uuid4())


@dataclass
class _ControlledScriptGate:
    started: asyncio.Event = field(default_factory=asyncio.Event)
    release: asyncio.Event = field(default_factory=asyncio.Event)


_CONTROLLED_SCRIPT_GATE = _ControlledScriptGate()
_HTTP_REQUEST_ATTEMPTS: list[int] = []
_TRANSIENT_HTTP_ERROR = "temporary test response failure"

_TASK_QUEUE = "sub-wf-integration"
_WORKFLOW_RESULT_TIMEOUT = 30

_CHILD_WORKFLOW_DEF: dict[str, Any] = {
    "schema_version": "2.0.0",
    "triggers": [
        {"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}},
    ],
    "nodes": [
        {
            "id": "child_script",
            "type": "script",
            "parameters": {"language": "bash", "code": "echo child_executed"},
        },
    ],
    "edges": [
        {"from": "child_trigger", "to": "child_script"},
    ],
}

_FAILING_CHILD_WORKFLOW_DEF: dict[str, Any] = {
    "schema_version": "2.0.0",
    "triggers": [
        {"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}},
    ],
    "nodes": [
        {
            "id": "child_script",
            "type": "script",
            "parameters": {"language": "bash", "code": "exit 1"},
        },
    ],
    "edges": [
        {"from": "child_trigger", "to": "child_script"},
    ],
}


def _parent_workflow_def() -> dict[str, Any]:
    """Build the parent workflow definition with a sub_workflow node."""
    return {
        "schema_version": "2.0.0",
        "triggers": [
            {"id": "trigger", "type": "manual_trigger", "parameters": {}},
        ],
        "nodes": [
            {
                "id": "sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {"greeting": "hello from parent"},
                },
            },
        ],
        "edges": [
            {"from": "trigger", "to": "sub_wf_node"},
        ],
    }


class _MockExecResult:
    """Mock for SQLModel exec() return value."""

    def __init__(self, value: object) -> None:
        self._value = value

    def first(self) -> object:
        """Return the stored value."""
        return self._value


# AAP-95035: records every object the setup activity would persist, so a test
# can assert the child Execution's created_by (DB-persisted initiator identity).
_CAPTURED_ADDS: list[Any] = []


class _MockSession:
    """Mock async DB session supporting exec/get/add/commit."""

    def __init__(
        self,
        exec_results: list[object] | None = None,
        child_workflow: object | None = None,
        child_version: object | None = None,
        child_versions: dict[str, object] | None = None,
        parent_execution_ids: set[str] | None = None,
    ) -> None:
        self._exec_results = list(exec_results or [])
        self._exec_idx = 0
        self._child_workflow = child_workflow
        self._child_version = child_version
        self._child_versions = child_versions or {}
        self._parent_execution_ids = parent_execution_ids or {_PARENT_EXECUTION_ID}

    async def exec(self, _query: object) -> _MockExecResult:
        """Return next pre-configured result."""
        if self._exec_idx < len(self._exec_results):
            val = self._exec_results[self._exec_idx]
            self._exec_idx += 1
            return _MockExecResult(val)
        return _MockExecResult(None)

    async def get(self, model: type, _id: object) -> object | None:
        """Return the configured child records, or a same-project parent execution.

        The idempotency check (``get(Execution, child_id)``) must see no existing record,
        the version-resolution path loads the child Workflow and published WorkflowVersion,
        and the project-scope gate loads the parent Execution.
        """
        model_name = model.__name__
        if model_name == "Workflow" and str(_id) == str(_CHILD_WF_ID):
            return self._child_workflow
        if model_name == "WorkflowVersion" and str(_id) == str(_CHILD_VERSION_ID):
            return self._child_version
        if model_name == "WorkflowVersion" and str(_id) in self._child_versions:
            return self._child_versions[str(_id)]
        if model_name == "Execution" and str(_id) in self._parent_execution_ids:
            return SimpleNamespace(project_id=_CHILD_PROJECT_ID, workflow_id=_PARENT_WORKFLOW_ID)
        return None

    def add(self, _obj: object) -> None:
        """Record the object for assertions (previously a no-op)."""
        _CAPTURED_ADDS.append(_obj)

    async def commit(self) -> None:
        """No-op."""


def _parent_workflow_metadata(execution_id: str = _PARENT_EXECUTION_ID) -> dict[str, Any]:
    """Build workflow_metadata so the parent populates _created_by_user_id."""
    return {
        "workflow_context": {
            "workflow": {
                "name": "parent-wf",
                "id": str(uuid4()),
                "version": 1,
                "published": True,
                "author": "test-author",
                "project_id": str(_CHILD_PROJECT_ID),
            },
            "execution": {
                "id": execution_id,
                "mode": "manual",
                "created_by": _PARENT_USER_ID,
                "created_by_user_id": _PARENT_USER_ID,
                "created_at": "2026-01-01T00:00:00Z",
                "workflow_version_id": str(uuid4()),
            },
        },
    }


def _mock_session_factory() -> Callable[..., contextlib.AbstractAsyncContextManager[_MockSession]]:
    """Build a session factory that returns mock sessions for the setup activity.

    ``_prepare_child_execution`` opens sessions in this order:
      Call 1 — idempotency check: ``session.get(Execution, id)`` only.
      Call 2 — workflow resolution: ``session.get(Workflow)``,
               ``session.get(WorkflowVersion)``, parent/project checks, and
               ``resolve_user_display_name`` (exec).

    (C3: the setup activity no longer persists the node row —
    ActivitySyncService reconstructs the I/O from the result — so there is no
    third session.) Every 2nd call (2, 4, 6, …) carries the child records and
    an ``exec_results`` entry for the user display-name lookup; all other calls
    return a bare session.
    """
    mock_workflow = SimpleNamespace(
        id=_CHILD_WF_ID,
        name="test-child-workflow",
        project_id=_CHILD_PROJECT_ID,
        created_by=_CHILD_CREATED_BY,
        published_version_id=_CHILD_VERSION_ID,
        is_enabled=True,
    )
    mock_version = SimpleNamespace(
        id=_CHILD_VERSION_ID,
        workflow_id=_CHILD_WF_ID,
        version=1,
        workflow_definition=_CHILD_WORKFLOW_DEF,
    )

    call_count = 0

    @contextlib.asynccontextmanager
    async def factory() -> AsyncIterator[_MockSession]:
        nonlocal call_count
        call_count += 1
        if call_count % 2 == 0:
            yield _MockSession(exec_results=[None], child_workflow=mock_workflow, child_version=mock_version)
        else:
            yield _MockSession()

    return factory


def _mock_session_factory_for_def(
    child_def: dict[str, Any],
    *,
    parent_execution_ids: set[str] | None = None,
) -> Callable[..., contextlib.AbstractAsyncContextManager[_MockSession]]:
    """Like _mock_session_factory but uses a custom child workflow definition."""
    mock_workflow = SimpleNamespace(
        id=_CHILD_WF_ID,
        name="test-child-workflow",
        project_id=_CHILD_PROJECT_ID,
        created_by=_CHILD_CREATED_BY,
        published_version_id=_CHILD_VERSION_ID,
        is_enabled=True,
    )
    mock_version = SimpleNamespace(
        id=_CHILD_VERSION_ID,
        workflow_id=_CHILD_WF_ID,
        version=1,
        workflow_definition=child_def,
    )

    call_count = 0

    @contextlib.asynccontextmanager
    async def factory() -> AsyncIterator[_MockSession]:
        nonlocal call_count
        call_count += 1
        if call_count % 2 == 0:
            yield _MockSession(
                exec_results=[None],
                child_workflow=mock_workflow,
                child_version=mock_version,
                parent_execution_ids=parent_execution_ids,
            )
        else:
            yield _MockSession(parent_execution_ids=parent_execution_ids)

    return factory


def _mock_session_factory_for_published_versions(
    child_workflow: object,
    versions: dict[str, object],
    parent_execution_ids: set[str],
) -> Callable[..., contextlib.AbstractAsyncContextManager[_MockSession]]:
    """Resolve mutable published-version pointers through the setup activity."""
    call_count = 0

    @contextlib.asynccontextmanager
    async def factory() -> AsyncIterator[_MockSession]:
        nonlocal call_count
        call_count += 1
        if call_count % 2 == 0:
            yield _MockSession(
                exec_results=[None],
                child_workflow=child_workflow,
                child_versions=versions,
                parent_execution_ids=parent_execution_ids,
            )
        else:
            yield _MockSession(parent_execution_ids=parent_execution_ids)

    return factory


def _build_activities(
    child_def: dict[str, Any] | None = None,
    *,
    script_activity: Callable[..., Any] = execute_script_activity,
    http_activity: Callable[..., Any] | None = None,
    session_factory: Callable[..., contextlib.AbstractAsyncContextManager[_MockSession]] | None = None,
    parent_execution_ids: set[str] | None = None,
) -> Sequence[Callable[..., Any]]:
    """Create all activities needed for the parent→child lifecycle."""
    factory = session_factory or (
        _mock_session_factory_for_def(child_def, parent_execution_ids=parent_execution_ids)
        if child_def is not None
        else _mock_session_factory()
    )
    setup = SubWorkflowSetupActivity(
        session_factory=factory,  # type: ignore[arg-type]
        task_queue=_TASK_QUEUE,
    )
    activities: list[Callable[..., Any]] = [
        manual_trigger,
        subworkflow_trigger,
        script_activity,
        fetch_workflow_runtime_settings,
        setup.run,
        _noop_cancel_approval_activity,
        _noop_cancel_agentic_activity,
    ]
    if http_activity is not None:
        activities.append(http_activity)
    return activities


def _child_workflow_def_with_declared_outputs() -> dict[str, Any]:
    """Child workflow that maps nested public outputs from a script result."""
    return {
        "schema_version": "2.0.0",
        "triggers": [
            {
                "id": "child_trigger",
                "type": "subworkflow_trigger",
                "parameters": {
                    "output_schema": {
                        "type": "object",
                        "properties": {
                            "release": {
                                "type": "object",
                                "properties": {
                                    "url": {"type": "string"},
                                    "labels": {"type": "array", "items": {"type": "string"}},
                                },
                                "required": ["url", "labels"],
                            }
                        },
                        "required": ["release"],
                    },
                    "output_mapping": {
                        "release.url": "${child_script.stdout_json.url}",
                        "release.labels": "${child_script.stdout_json.labels}",
                    },
                },
            }
        ],
        "nodes": [
            {
                "id": "child_script",
                "type": "script",
                "parameters": {
                    "language": "python",
                    "code": (
                        "import json\n"
                        "print(json.dumps({'url': 'https://example.test/release', "
                        "'labels': ['stable', 'linux'], 'internal_token': 'do-not-expose'}))"
                    ),
                },
            },
        ],
        "edges": [{"from": "child_trigger", "to": "child_script"}],
    }


def _child_workflow_def_with_mapped_inputs_and_optional_outputs() -> dict[str, Any]:
    """Child contract covering mapped input values and null/omitted/nested outputs."""
    return {
        "schema_version": "2.0.0",
        "triggers": [
            {
                "id": "child_trigger",
                "type": "subworkflow_trigger",
                "parameters": {
                    "input_schema": {
                        "type": "object",
                        "properties": {
                            "static_value": {"type": "string"},
                            "expression_value": {"type": "string"},
                        },
                        "required": ["static_value", "expression_value"],
                    },
                    "output_schema": {
                        "type": "object",
                        "properties": {
                            "release": {
                                "type": "object",
                                "properties": {
                                    "static_value": {"type": "string"},
                                    "expression_value": {"type": "string"},
                                    "nested": {
                                        "type": "object",
                                        "properties": {"value": {"type": "string"}},
                                        "required": ["value"],
                                    },
                                    "nullable_value": {"type": ["string", "null"]},
                                    "optional_value": {"type": "string"},
                                },
                                "required": ["static_value", "expression_value", "nested", "nullable_value"],
                            }
                        },
                        "required": ["release"],
                    },
                    "output_mapping": {
                        "release.static_value": "${child_script.stdout_json.static_value}",
                        "release.expression_value": "${child_script.stdout_json.expression_value}",
                        "release.nested": "${child_script.stdout_json.nested}",
                        "release.nullable_value": "${child_script.stdout_json.nullable_value}",
                    },
                },
            }
        ],
        "nodes": [
            {
                "id": "child_script",
                "type": "script",
                "parameters": {
                    "language": "python",
                    "code": (
                        "import json\n"
                        "print(json.dumps({"
                        '"static_value": "${child_trigger.static_value}", '
                        '"expression_value": "${child_trigger.expression_value}", '
                        '"nested": {"value": "nested-child-value"}, '
                        '"nullable_value": None'
                        "}))"
                    ),
                },
            },
        ],
        "edges": [{"from": "child_trigger", "to": "child_script"}],
    }


def _child_workflow_def_with_script(code: str, *, timeout: int | None = None) -> dict[str, Any]:
    """Build a child that runs one script, optionally with a node timeout."""
    node: dict[str, Any] = {
        "id": "child_script",
        "type": "script",
        "parameters": {"language": "bash", "code": code},
    }
    if timeout is not None:
        node["settings"] = {"timeout": timeout}
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
        "nodes": [node],
        "edges": [{"from": "child_trigger", "to": "child_script"}],
    }


def _child_workflow_def_with_versioned_output(code: str) -> dict[str, Any]:
    """Published child definition whose public output identifies the resolved version."""
    return {
        "schema_version": "2.0.0",
        "triggers": [
            {
                "id": "child_trigger",
                "type": "subworkflow_trigger",
                "parameters": {
                    "output_schema": {
                        "type": "object",
                        "properties": {"version": {"type": "string"}},
                        "required": ["version"],
                    },
                    "output_mapping": {"version": "${child_script.stdout_json.version}"},
                },
            }
        ],
        "nodes": [
            {
                "id": "child_script",
                "type": "script",
                "parameters": {"language": "bash", "code": code},
            }
        ],
        "edges": [{"from": "child_trigger", "to": "child_script"}],
    }


@activity.defn(name=ActivityName.SCRIPT)
async def _controlled_script_activity(
    input_config: dict[str, Any],
    _output_config: dict[str, str] | None,
) -> dict[str, Any]:
    """Test activity that can hold a child in-flight until the test cancels it."""
    code = input_config.get("code")
    if code == "hold-for-test-cancellation" or (isinstance(code, str) and code.startswith("hold-version:")):
        _CONTROLLED_SCRIPT_GATE.started.set()
        while not _CONTROLLED_SCRIPT_GATE.release.is_set():
            activity.heartbeat()
            try:
                await asyncio.wait_for(_CONTROLLED_SCRIPT_GATE.release.wait(), timeout=0.05)
            except TimeoutError:
                continue
    output: dict[str, Any] = {"return_code": 0, "stdout": str(code or ""), "stderr": ""}
    if isinstance(code, str) and code.startswith(("version:", "hold-version:")):
        output["stdout_json"] = {"version": code.partition(":")[2]}
    return {"output": output}


@activity.defn(name=ActivityName.CANCEL_APPROVAL)
async def _noop_cancel_approval_activity(_execution_id: str) -> dict[str, Any]:
    """Keep cancellation tests focused on Temporal child propagation."""
    return {}


@activity.defn(name=ActivityName.CANCEL_AGENTIC)
async def _noop_cancel_agentic_activity(
    _execution_id: str,
    _node_id: str | None = None,
    _reason: str = "Workflow cancelled",
) -> dict[str, Any]:
    """Keep cancellation tests focused on Temporal child propagation."""
    return {}


@activity.defn(name=ActivityName.HTTP_REQUEST)
async def _retrying_http_activity(
    _input_config: dict[str, Any],
    _output_config: dict[str, str] | None,
) -> dict[str, Any]:
    """Fail once, then succeed so child-level Temporal activity retry is observable."""
    _HTTP_REQUEST_ATTEMPTS.append(len(_HTTP_REQUEST_ATTEMPTS) + 1)
    if len(_HTTP_REQUEST_ATTEMPTS) == 1:
        raise ApplicationError(_TRANSIENT_HTTP_ERROR)
    return {"output": {"status_code": 200, "body": {"ok": True}, "headers": {}, "elapsed": 0.01}}


def _reset_controlled_script_gate() -> tuple[asyncio.Event, asyncio.Event]:
    """Create per-test events used by the controlled script activity."""
    _CONTROLLED_SCRIPT_GATE.started = asyncio.Event()
    _CONTROLLED_SCRIPT_GATE.release = asyncio.Event()
    return _CONTROLLED_SCRIPT_GATE.started, _CONTROLLED_SCRIPT_GATE.release


def _parent_workflow_def_with_downstream(downstream_code: str | None = None) -> dict[str, Any]:
    """Parent workflow with a downstream script that consumes sub-workflow output."""
    if downstream_code is None:
        downstream_code = (
            "import json, sys\n"
            'sys.stdout.write(json.dumps({"child_id": "${sub_wf_node.child_execution_id}",'
            ' "child_status": "${sub_wf_node.child_status}",'
            ' "child_wf_name": "${sub_wf_node.child_workflow_name}",'
            ' "child_workflow_version": "${sub_wf_node.child_workflow_version}"}))'
        )
    return {
        "schema_version": "2.0.0",
        "triggers": [
            {"id": "trigger", "type": "manual_trigger", "parameters": {}},
        ],
        "nodes": [
            {
                "id": "sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {"greeting": "hello from parent"},
                },
            },
            {
                "id": "downstream_script",
                "type": "script",
                "parameters": {
                    "language": "python",
                    "code": downstream_code,
                },
            },
        ],
        "edges": [
            {"from": "trigger", "to": "sub_wf_node"},
            {"from": "sub_wf_node", "to": "downstream_script"},
        ],
    }


async def _run_parent_workflow(
    temporal_env: object,
    workflow_def: dict[str, Any] | None = None,
    workflow_name: str = "sub-wf-integration",
    child_workflow_def: dict[str, Any] | None = None,
    workflow_metadata: dict[str, Any] | None = None,
    input_data: dict[str, Any] | None = None,
    execution_id: str = _PARENT_EXECUTION_ID,
    http_activity: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Start a parent workflow and return its raw result."""
    from temporalio.testing import WorkflowEnvironment

    assert isinstance(temporal_env, WorkflowEnvironment)
    activities = _build_activities(
        child_def=child_workflow_def,
        http_activity=http_activity,
        parent_execution_ids={execution_id},
    )
    async with Worker(
        temporal_env.client,
        task_queue=_TASK_QUEUE,
        workflows=[OrchestratorWorkflow],
        activities=activities,
    ):
        svc = TemporalExecutionService(
            temporal_client=temporal_env.client,
            task_queue=_TASK_QUEUE,
        )
        start = await svc.start_workflow(
            workflow_def=workflow_def or _parent_workflow_def(),
            workflow_name=workflow_name,
            trigger_node_id="trigger",
            input_data=input_data,
            include_node_results=True,
            execution_id=execution_id,
            workflow_metadata=workflow_metadata or _parent_workflow_metadata(execution_id),
        )
        handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
        raw: dict[str, Any] = await asyncio.wait_for(handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
        return raw


async def _start_parent_workflow(
    temporal_env: object,
    workflow_def: dict[str, Any],
    *,
    workflow_name: str,
    input_data: dict[str, Any] | None = None,
    execution_id: str = _PARENT_EXECUTION_ID,
    workflow_metadata: dict[str, Any] | None = None,
) -> WorkflowHandle[Any, Any]:
    """Start a parent under an already-running test worker and return its handle."""
    from temporalio.testing import WorkflowEnvironment

    assert isinstance(temporal_env, WorkflowEnvironment)
    service = TemporalExecutionService(temporal_client=temporal_env.client, task_queue=_TASK_QUEUE)
    start = await service.start_workflow(
        workflow_def=workflow_def,
        workflow_name=workflow_name,
        trigger_node_id="trigger",
        input_data=input_data,
        include_node_results=True,
        execution_id=execution_id,
        workflow_metadata=workflow_metadata or _parent_workflow_metadata(execution_id),
    )
    return temporal_env.client.get_workflow_handle(start.temporal_workflow_id)


def _child_temporal_workflow_id(parent_execution_id: str = _PARENT_EXECUTION_ID) -> str:
    child_execution_id = uuid5(_SUB_WORKFLOW_NAMESPACE, f"{parent_execution_id}:sub_wf_node")
    return f"test-child-workflow-{child_execution_id}"


def _parent_workflow_with_child_and_downstream(
    *, continue_on_failure: bool, timeout: int | None = None
) -> dict[str, Any]:
    """Parent graph used to verify cancellation/timeout continuation semantics."""
    settings: dict[str, Any] = {"continue_on_failure": continue_on_failure}
    if timeout is not None:
        settings["timeout"] = timeout
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {},
                },
                "settings": settings,
            },
            {
                "id": "downstream_script",
                "type": "script",
                "parameters": {"language": "bash", "code": "downstream-ran"},
            },
        ],
        "edges": [
            {"from": "trigger", "to": "sub_wf_node"},
            {"from": "sub_wf_node", "to": "downstream_script"},
        ],
    }


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowLifecycle:
    """Prove the parent→child→parent lifecycle through real Temporal."""

    async def test_parent_completes_after_child(self, temporal_env: object) -> None:
        """Full lifecycle: parent triggers child via sub_workflow node, child runs, parent completes."""
        result = await _run_parent_workflow(temporal_env)

        assert result["status"] == "completed"

    async def test_sub_workflow_node_in_completed_activities(self, temporal_env: object) -> None:
        """The sub_workflow node appears in parent's completed_activities list."""
        result = await _run_parent_workflow(temporal_env)

        assert "sub_wf_node" in result["completed_activities"]

    async def test_get_completed_nodes_query_includes_sub_workflow(self, temporal_env: object) -> None:
        """The real get_completed_nodes query returns the sub_workflow node on a real execution.

        This is the authoritative completion source the activity finalizer uses to mark the
        sub_workflow activity row COMPLETED (the node emits no ACTIVITY_TASK_COMPLETED event
        of its own). Together with the persisted-status finalizer tests, this covers the
        real path: real execution -> query -> finalizer -> persisted COMPLETED.
        """
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=_build_activities(),
        ):
            svc = TemporalExecutionService(temporal_client=temporal_env.client, task_queue=_TASK_QUEUE)
            start = await svc.start_workflow(
                workflow_def=_parent_workflow_def(),
                workflow_name="sub-wf-completed-query",
                trigger_node_id="trigger",
                include_node_results=True,
                execution_id=_PARENT_EXECUTION_ID,
                workflow_metadata=_parent_workflow_metadata(),
            )
            handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
            await asyncio.wait_for(handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)

            completed = await handle.query("get_completed_nodes")
        assert isinstance(completed, list)
        assert "sub_wf_node" in completed

    async def test_completion_payload_recovers_sub_workflow(self, temporal_env: object) -> None:
        """The completion result payload (the query-failure fallback) yields the sub_workflow node.

        Validates that a transient get_completed_nodes query failure cannot mislabel a
        successful sub_workflow node: the payload fallback (completed_activities minus
        failed_activities) recovers it from real execution output.
        """
        result = await _run_parent_workflow(temporal_env)

        assert "sub_wf_node" in result["completed_nodes"]
        # completed_nodes is a positive marker, disjoint from failures.
        assert set(result["failed_activities"]).isdisjoint(result["completed_nodes"])

    async def test_child_execution_id_is_deterministic(self, temporal_env: object) -> None:
        """Child execution ID is UUID5(namespace, parent_exec:node_id)."""
        result = await _run_parent_workflow(temporal_env)

        sub_wf_output = result["activity_outputs"]["sub_wf_node"]
        expected_child_id = str(uuid5(_SUB_WORKFLOW_NAMESPACE, f"{_PARENT_EXECUTION_ID}:sub_wf_node"))
        assert sub_wf_output["child_execution_id"] == expected_child_id

    async def test_child_status_is_completed(self, temporal_env: object) -> None:
        """Parent reports child_status as 'completed'."""
        result = await _run_parent_workflow(temporal_env)

        sub_wf_output = result["activity_outputs"]["sub_wf_node"]
        assert sub_wf_output["child_status"] == "completed"

    async def test_child_workflow_metadata_in_output(self, temporal_env: object) -> None:
        """Parent output includes child workflow identity fields."""
        result = await _run_parent_workflow(temporal_env)

        sub_wf_output = result["activity_outputs"]["sub_wf_node"]
        assert sub_wf_output["child_workflow_id"] == str(_CHILD_WF_ID)
        assert sub_wf_output["child_workflow_name"] == "test-child-workflow"
        assert sub_wf_output["child_workflow_version"] == 1

    async def test_child_execution_persists_parent_identity(self, temporal_env: object) -> None:
        """Child Execution is owned by the top-level initiator, not the child's author.

        AAP-95035: asserts the actual persisted Execution object (created_by /
        updated_by / lineage), not a mocked helper call.
        """
        _CAPTURED_ADDS.clear()
        await _run_parent_workflow(temporal_env)

        children = [o for o in _CAPTURED_ADDS if getattr(o, "workflow_id", None) == _CHILD_WF_ID]
        assert children, "setup activity did not persist a child Execution"
        child = children[0]
        # DB ownership fields are the parent's initiator, even though the child
        # workflow's own author (_CHILD_CREATED_BY) is different.
        assert str(child.created_by) == _PARENT_USER_ID
        assert str(child.updated_by) == _PARENT_USER_ID
        assert str(child.created_by) != str(_CHILD_CREATED_BY)
        # Lineage metadata points back at the parent execution.
        assert child.execution_metadata["parent_execution_id"] == _PARENT_EXECUTION_ID
        assert child.execution_metadata["subworkflow_invocation_started_at"]

    async def test_trigger_in_completed_activities(self, temporal_env: object) -> None:
        """The manual trigger node appears in completed_activities."""
        result = await _run_parent_workflow(temporal_env)

        assert "trigger" in result["completed_activities"]

    async def test_result_structure_matches_build_result(self, temporal_env: object) -> None:
        """Result dict has all keys produced by _build_result."""
        result = await _run_parent_workflow(temporal_env)

        assert set(result.keys()) == {
            "status",
            "execution_id",
            "activity_outputs",
            "activity_inputs",
            "completed_activities",
            "completed_nodes",
            "failed_activities",
            "cancelled_activities",
        }
        assert result["failed_activities"] == {}
        assert result["cancelled_activities"] == {}

    async def test_sub_workflow_output_validates_against_public_result_model(self, temporal_env: object) -> None:
        """Runtime output validates against the SubWorkflowOutput model."""
        result = await _run_parent_workflow(temporal_env)

        sub_wf_output = result["activity_outputs"]["sub_wf_node"]
        validated = SubWorkflowOutput.model_validate(sub_wf_output)

        expected_child_id = str(uuid5(_SUB_WORKFLOW_NAMESPACE, f"{_PARENT_EXECUTION_ID}:sub_wf_node"))
        assert validated.child_execution_id == expected_child_id
        assert validated.child_status == "completed"
        assert validated.child_workflow_id == str(_CHILD_WF_ID)
        assert validated.child_workflow_name == "test-child-workflow"
        assert validated.child_workflow_version == 1
        assert validated.outputs is None
        assert "Result" not in validated.model_dump()
        assert "StatusCode" not in validated.model_dump()

    async def test_parent_waits_for_separate_child_before_scheduling_downstream(self, temporal_env: object) -> None:
        """The parent blocks on its child and only schedules downstream after child completion."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        parent_execution_id = str(uuid4())
        script_started, release_script = _reset_controlled_script_gate()
        _CAPTURED_ADDS.clear()
        child_def = _child_workflow_def_with_script("hold-for-test-cancellation")

        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=_build_activities(
                child_def,
                script_activity=_controlled_script_activity,
                parent_execution_ids={parent_execution_id},
            ),
        ):
            parent_handle = await _start_parent_workflow(
                temporal_env,
                _parent_workflow_def_child_failure_with_downstream(),
                workflow_name="sub-wf-parent-waits-for-child",
                execution_id=parent_execution_id,
                workflow_metadata=_parent_workflow_metadata(parent_execution_id),
            )
            await asyncio.wait_for(script_started.wait(), timeout=10)
            child_handle = temporal_env.client.get_workflow_handle(_child_temporal_workflow_id(parent_execution_id))

            parent_description = await parent_handle.describe()
            parent_history = [event async for event in parent_handle.fetch_history_events()]
            downstream_schedules = [
                event
                for event in parent_history
                if event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
                and event.activity_task_scheduled_event_attributes.activity_id == "downstream_script"
            ]
            assert parent_description.status is not None
            assert parent_description.status.name == "RUNNING"
            assert downstream_schedules == []

            release_script.set()
            child_result = await asyncio.wait_for(child_handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
            parent_result = await asyncio.wait_for(parent_handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)

        assert child_result["status"] == "completed"
        assert parent_result["status"] == "completed"
        assert "downstream_script" in parent_result["completed_activities"]
        child_execution_id = parent_result["activity_outputs"]["sub_wf_node"]["child_execution_id"]
        assert child_execution_id != parent_execution_id
        child_records = [record for record in _CAPTURED_ADDS if getattr(record, "workflow_id", None) == _CHILD_WF_ID]
        assert len(child_records) == 1
        assert str(child_records[0].id) == child_execution_id
        assert child_records[0].execution_metadata["parent_execution_id"] == parent_execution_id


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowDownstreamOutputConsumption:
    """Prove downstream parent nodes consume SubWorkflowOutput via template resolution."""

    async def test_declared_outputs_round_trip_through_temporal_to_parent(self, temporal_env: object) -> None:
        """Declared nested child values survive the Temporal boundary and resolve in the parent."""
        release_url = "https://example.test/release"
        downstream_code = (
            'import json, sys\nsys.stdout.write(json.dumps({"release_url": "${sub_wf_node.outputs.release.url}"}))'
        )
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_downstream(downstream_code),
            workflow_name="sub-wf-declared-output-integration",
            child_workflow_def=_child_workflow_def_with_declared_outputs(),
        )

        assert result["status"] == "completed"
        sub_workflow_output = SubWorkflowOutput.model_validate(result["activity_outputs"]["sub_wf_node"])
        assert sub_workflow_output.outputs == {
            "release": {"url": release_url, "labels": ["stable", "linux"]},
        }
        assert "internal_token" not in str(sub_workflow_output.outputs)

        downstream_input = result["activity_inputs"]["downstream_script"]["code"]
        assert "${sub_wf_node.outputs.release.url}" not in downstream_input
        assert release_url in downstream_input
        assert result["activity_outputs"]["downstream_script"]["stdout_json"]["release_url"] == release_url

    async def test_static_and_expression_inputs_and_nullable_optional_nested_outputs(
        self, temporal_env: object
    ) -> None:
        """Input mapping and the public output contract survive the complete Temporal boundary."""
        _CAPTURED_ADDS.clear()
        workflow_def = _parent_workflow_def_with_downstream(
            'import json, sys\nsys.stdout.write(json.dumps({"nested": "${sub_wf_node.outputs.release.nested.value}"}))'
        )
        workflow_def["nodes"][0]["parameters"]["input_mapping"] = {
            "static_value": "literal-from-parent",
            "expression_value": "${trigger.expression_value}",
        }

        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=workflow_def,
            workflow_name="sub-wf-mapped-inputs-optional-output",
            child_workflow_def=_child_workflow_def_with_mapped_inputs_and_optional_outputs(),
            input_data={"expression_value": "resolved-from-parent-trigger"},
        )

        assert result["status"] == "completed"
        child_executions = [record for record in _CAPTURED_ADDS if getattr(record, "workflow_id", None) == _CHILD_WF_ID]
        assert len(child_executions) == 1
        assert child_executions[0].input_data == {
            "static_value": "literal-from-parent",
            "expression_value": "resolved-from-parent-trigger",
        }

        subworkflow_output = SubWorkflowOutput.model_validate(result["activity_outputs"]["sub_wf_node"])
        assert subworkflow_output.outputs is not None
        assert subworkflow_output.outputs == {
            "release": {
                "static_value": "literal-from-parent",
                "expression_value": "resolved-from-parent-trigger",
                "nested": {"value": "nested-child-value"},
                "nullable_value": None,
            }
        }
        release_outputs = subworkflow_output.outputs["release"]
        assert isinstance(release_outputs, dict)
        assert "optional_value" not in release_outputs
        assert result["activity_outputs"]["downstream_script"]["stdout_json"]["nested"] == "nested-child-value"

    async def test_downstream_node_receives_resolved_child_execution_id(self, temporal_env: object) -> None:
        """The downstream script's parameters contain the actual UUID, not the raw template."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_downstream(),
            workflow_name="sub-wf-downstream-integration",
        )

        assert result["status"] == "completed"

        downstream_input = result["activity_inputs"]["downstream_script"]
        expected_child_id = str(uuid5(_SUB_WORKFLOW_NAMESPACE, f"{_PARENT_EXECUTION_ID}:sub_wf_node"))
        assert "${sub_wf_node.child_execution_id}" not in downstream_input["code"]
        assert expected_child_id in downstream_input["code"]

    async def test_downstream_node_receives_resolved_child_status(self, temporal_env: object) -> None:
        """The downstream script's parameters contain 'completed', not the raw template."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_downstream(),
            workflow_name="sub-wf-downstream-integration",
        )

        downstream_input = result["activity_inputs"]["downstream_script"]
        assert "${sub_wf_node.child_status}" not in downstream_input["code"]
        assert "completed" in downstream_input["code"]

    async def test_downstream_script_produces_structured_output(self, temporal_env: object) -> None:
        """The downstream script executes with resolved values and produces correct JSON output."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_downstream(),
            workflow_name="sub-wf-downstream-integration",
        )

        downstream_output = result["activity_outputs"]["downstream_script"]
        expected_child_id = str(uuid5(_SUB_WORKFLOW_NAMESPACE, f"{_PARENT_EXECUTION_ID}:sub_wf_node"))

        assert downstream_output["stdout_json"]["child_id"] == expected_child_id
        assert downstream_output["stdout_json"]["child_status"] == "completed"
        assert downstream_output["stdout_json"]["child_wf_name"] == "test-child-workflow"
        assert downstream_output["stdout_json"]["child_workflow_version"] == "1"

    async def test_both_sub_workflow_and_downstream_in_completed(self, temporal_env: object) -> None:
        """Both sub_wf_node and downstream_script appear in completed_activities."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_downstream(),
            workflow_name="sub-wf-downstream-integration",
        )

        assert "sub_wf_node" in result["completed_activities"]
        assert "downstream_script" in result["completed_activities"]
        assert result["failed_activities"] == {}

    async def test_parent_completes_with_downstream(self, temporal_env: object) -> None:
        """Parent workflow with a downstream node completes successfully."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_downstream(),
            workflow_name="sub-wf-downstream-integration",
        )

        assert result["status"] == "completed"


def _parent_workflow_def_with_failing_child() -> dict[str, Any]:
    """Parent workflow where the sub-workflow node targets a failing child."""
    return {
        "schema_version": "2.0.0",
        "triggers": [
            {"id": "trigger", "type": "manual_trigger", "parameters": {}},
        ],
        "nodes": [
            {
                "id": "sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {},
                },
            },
        ],
        "edges": [
            {"from": "trigger", "to": "sub_wf_node"},
        ],
    }


def _parent_workflow_def_child_failure_with_downstream() -> dict[str, Any]:
    """Parent with a failing sub-workflow followed by a downstream node."""
    return {
        "schema_version": "2.0.0",
        "triggers": [
            {"id": "trigger", "type": "manual_trigger", "parameters": {}},
        ],
        "nodes": [
            {
                "id": "sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {},
                },
            },
            {
                "id": "downstream_script",
                "type": "script",
                "parameters": {"language": "bash", "code": "echo should_not_run"},
            },
        ],
        "edges": [
            {"from": "trigger", "to": "sub_wf_node"},
            {"from": "sub_wf_node", "to": "downstream_script"},
        ],
    }


def _parent_workflow_def_child_failure_cof() -> dict[str, Any]:
    """Parent with a failing sub-workflow that has continue_on_failure=true."""
    return {
        "schema_version": "2.0.0",
        "triggers": [
            {"id": "trigger", "type": "manual_trigger", "parameters": {}},
        ],
        "nodes": [
            {
                "id": "sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {},
                },
                "settings": {"continue_on_failure": True},
            },
            {
                "id": "downstream_script",
                "type": "script",
                "parameters": {"language": "bash", "code": "echo ran_after_failure"},
            },
        ],
        "edges": [
            {"from": "trigger", "to": "sub_wf_node"},
            {"from": "sub_wf_node", "to": "downstream_script"},
        ],
    }


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowPublishedVersionLifecycle:
    """Exercise publication changes across actual parent and child Temporal runs."""

    async def test_draft_is_ignored_compatible_republish_keeps_inflight_version_and_next_run_uses_latest(
        self, temporal_env: object
    ) -> None:
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        parent_execution_v1 = str(uuid4())
        parent_execution_v2 = str(uuid4())
        version_v1_id = uuid4()
        version_v2_id = uuid4()
        child_workflow = SimpleNamespace(
            id=_CHILD_WF_ID,
            name="test-child-workflow",
            project_id=_CHILD_PROJECT_ID,
            created_by=_CHILD_CREATED_BY,
            published_version_id=version_v1_id,
            is_enabled=True,
        )
        version_v1_definition = _child_workflow_def_with_versioned_output("hold-version:v1")
        version_v2_definition = _child_workflow_def_with_versioned_output("version:v2")
        assert (
            version_v1_definition["triggers"][0]["parameters"]["output_schema"]
            == version_v2_definition["triggers"][0]["parameters"]["output_schema"]
        )
        versions: dict[str, object] = {
            str(version_v1_id): SimpleNamespace(
                id=version_v1_id,
                workflow_id=_CHILD_WF_ID,
                version=1,
                workflow_definition=version_v1_definition,
            ),
            # This version exists as a draft while v1 remains the published version.
            str(version_v2_id): SimpleNamespace(
                id=version_v2_id,
                workflow_id=_CHILD_WF_ID,
                version=2,
                workflow_definition=version_v2_definition,
            ),
        }
        factory = _mock_session_factory_for_published_versions(
            child_workflow,
            versions,
            {parent_execution_v1, parent_execution_v2},
        )
        script_started, release_script = _reset_controlled_script_gate()
        _CAPTURED_ADDS.clear()
        parent_definition = _parent_workflow_def_with_failing_child()
        parent_definition_before_runs = deepcopy(parent_definition)

        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=_build_activities(script_activity=_controlled_script_activity, session_factory=factory),
        ):
            first_parent = await _start_parent_workflow(
                temporal_env,
                parent_definition,
                workflow_name="sub-wf-published-v1-inflight",
                execution_id=parent_execution_v1,
                workflow_metadata=_parent_workflow_metadata(parent_execution_v1),
            )
            # The worker has resolved the selected published version and started its v1 child.
            await asyncio.wait_for(script_started.wait(), timeout=10)

            # A v2 draft exists but is not yet published. Publishing it while v1
            # is already running must not mutate that in-flight child definition.
            child_workflow.published_version_id = version_v2_id
            release_script.set()
            first_result = await asyncio.wait_for(first_parent.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)

            second_parent = await _start_parent_workflow(
                temporal_env,
                parent_definition,
                workflow_name="sub-wf-published-v2-next-run",
                execution_id=parent_execution_v2,
                workflow_metadata=_parent_workflow_metadata(parent_execution_v2),
            )
            second_result = await asyncio.wait_for(second_parent.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)

        assert first_result["status"] == "completed"
        assert first_result["activity_outputs"]["sub_wf_node"]["outputs"]["version"] == "v1"
        assert second_result["status"] == "completed"
        assert second_result["activity_outputs"]["sub_wf_node"]["outputs"]["version"] == "v2"
        assert parent_definition == parent_definition_before_runs

        child_executions = [record for record in _CAPTURED_ADDS if getattr(record, "workflow_id", None) == _CHILD_WF_ID]
        assert len(child_executions) == 2
        assert {record.workflow_version_id for record in child_executions} == {version_v1_id, version_v2_id}
        by_parent = {record.execution_metadata["parent_execution_id"]: record for record in child_executions}
        assert by_parent[parent_execution_v1].workflow_version_id == version_v1_id
        assert by_parent[parent_execution_v2].workflow_version_id == version_v2_id


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowDepthGuard:
    """Keep the runtime nesting-depth check active as a publication-time fallback."""

    async def test_depth_ten_fails_before_a_child_execution_is_started(self, temporal_env: object) -> None:
        _CAPTURED_ADDS.clear()
        metadata = _parent_workflow_metadata()
        metadata["sub_workflow_depth"] = 10

        result = await _run_parent_workflow(
            temporal_env,
            workflow_name="sub-wf-depth-guard",
            workflow_metadata=metadata,
        )

        assert result["status"] == "failed"
        assert "sub_wf_node" in result["failed_activities"]
        assert "nesting depth 10 exceeds maximum (10)" in result["failed_activities"]["sub_wf_node"]
        assert _CAPTURED_ADDS == []


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowChildFailure:
    """Prove that child failure correctly propagates through the engine's failure path."""

    async def test_child_failure_marks_parent_as_failed(self, temporal_env: object) -> None:
        """When child fails, parent workflow status is 'failed'."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_failing_child(),
            workflow_name="sub-wf-child-failure",
            child_workflow_def=_FAILING_CHILD_WORKFLOW_DEF,
        )

        assert result["status"] == "failed"

    async def test_child_failure_records_sub_wf_node_as_failed(self, temporal_env: object) -> None:
        """The sub_wf_node must appear in failed_activities with a meaningful error."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_failing_child(),
            workflow_name="sub-wf-child-failure",
            child_workflow_def=_FAILING_CHILD_WORKFLOW_DEF,
        )

        assert "sub_wf_node" in result["failed_activities"]
        assert "Sub-workflow failed" in result["failed_activities"]["sub_wf_node"]

    async def test_child_failure_preserves_output_details(self, temporal_env: object) -> None:
        """Failed sub-workflow node's namespace still contains child execution details."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_failing_child(),
            workflow_name="sub-wf-child-failure",
            child_workflow_def=_FAILING_CHILD_WORKFLOW_DEF,
        )

        sub_wf_output = result["activity_outputs"]["sub_wf_node"]
        assert sub_wf_output["child_status"] == "failed"
        assert "StatusCode" not in sub_wf_output
        expected_child_id = str(uuid5(_SUB_WORKFLOW_NAMESPACE, f"{_PARENT_EXECUTION_ID}:sub_wf_node"))
        assert sub_wf_output["child_execution_id"] == expected_child_id

    async def test_child_failure_skips_downstream(self, temporal_env: object) -> None:
        """When child fails with continue_on_failure=false, downstream nodes do not execute."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_child_failure_with_downstream(),
            workflow_name="sub-wf-child-failure-downstream",
            child_workflow_def=_FAILING_CHILD_WORKFLOW_DEF,
        )

        assert result["status"] == "failed"
        assert "downstream_script" not in result["completed_activities"]
        assert "sub_wf_node" in result["failed_activities"]

    async def test_child_failure_cof_runs_downstream(self, temporal_env: object) -> None:
        """When child fails with continue_on_failure=true, downstream nodes still execute."""
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_child_failure_cof(),
            workflow_name="sub-wf-child-failure-cof",
            child_workflow_def=_FAILING_CHILD_WORKFLOW_DEF,
        )

        assert result["status"] == "completed_with_errors"
        assert "sub_wf_node" in result["failed_activities"]
        assert "downstream_script" in result["completed_activities"]

    async def test_child_failure_no_retry(self, temporal_env: object) -> None:
        """Sub-workflow nodes must not be retried (NodeSettingsNoRetry)."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_failing_child(),
            workflow_name="sub-wf-no-retry",
            child_workflow_def=_FAILING_CHILD_WORKFLOW_DEF,
        )

        assert result["status"] == "failed"
        assert "sub_wf_node" in result["failed_activities"]
        child_executions = [record for record in _CAPTURED_ADDS if getattr(record, "workflow_id", None) == _CHILD_WF_ID]
        assert len(child_executions) == 1

        parent_handle = temporal_env.client.get_workflow_handle(f"sub-wf-no-retry-{_PARENT_EXECUTION_ID}")
        child_start_events = [
            event
            async for event in parent_handle.fetch_history_events()
            if event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED
        ]
        assert len(child_start_events) == 1


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowCancellation:
    """Exercise parent/child cancellation while a real child workflow is in flight."""

    @pytest.mark.parametrize(
        ("continue_on_failure", "expected_status", "downstream_runs"),
        [
            (False, "failed", False),
            (True, "completed_with_errors", True),
        ],
    )
    async def test_child_initiated_cancellation_while_parent_waits_marks_step_cancelled_and_honors_continue_on_failure(
        self,
        temporal_env: object,
        continue_on_failure: bool,  # noqa: FBT001
        expected_status: str,
        downstream_runs: bool,  # noqa: FBT001
    ) -> None:
        """Cancel the child while the parent awaits it; the node itself is not retried."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        script_started, _release_script = _reset_controlled_script_gate()
        child_def = _child_workflow_def_with_script("hold-for-test-cancellation")
        parent_execution_id = str(uuid4())
        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=_build_activities(
                child_def,
                script_activity=_controlled_script_activity,
                parent_execution_ids={parent_execution_id},
            ),
        ):
            parent_handle = await _start_parent_workflow(
                temporal_env,
                _parent_workflow_with_child_and_downstream(continue_on_failure=continue_on_failure),
                workflow_name=f"sub-wf-child-cancel-cof-{continue_on_failure}",
                execution_id=parent_execution_id,
                workflow_metadata=_parent_workflow_metadata(parent_execution_id),
            )
            await asyncio.wait_for(script_started.wait(), timeout=10)
            parent_description = await parent_handle.describe()
            assert parent_description.status is not None
            assert parent_description.status.name == "RUNNING"
            child_handle = temporal_env.client.get_workflow_handle(_child_temporal_workflow_id(parent_execution_id))
            # The child activity is deliberately held here, so the parent is still
            # awaiting it when cancellation is initiated directly on the child.
            await child_handle.cancel()
            result = await asyncio.wait_for(parent_handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
            with pytest.raises(WorkflowFailureError) as child_failure:
                await child_handle.result()

            child_start_events = [
                event
                async for event in parent_handle.fetch_history_events()
                if event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED
            ]

        assert len(child_start_events) == 1
        assert isinstance(child_failure.value.cause, TemporalCancelledError)
        child_executions = [record for record in _CAPTURED_ADDS if getattr(record, "workflow_id", None) == _CHILD_WF_ID]
        assert len(child_executions) == 1
        assert child_executions[0].execution_metadata["parent_execution_id"] == parent_execution_id
        assert child_executions[0].execution_metadata["parent_node_id"] == "sub_wf_node"
        assert result["status"] == expected_status
        assert "sub_wf_node" in result["cancelled_activities"]
        assert "sub_wf_node" not in result["failed_activities"]
        assert result["activity_outputs"]["sub_wf_node"]["child_status"] == "cancelled"
        assert ("downstream_script" in result["completed_activities"]) is downstream_runs

    async def test_parent_cancellation_propagates_to_in_flight_child(self, temporal_env: object) -> None:
        """Cancel the parent while it waits and verify Temporal also cancels the child."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        script_started, _release_script = _reset_controlled_script_gate()
        child_def = _child_workflow_def_with_script("hold-for-test-cancellation")
        parent_execution_id = str(uuid4())
        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=_build_activities(
                child_def,
                script_activity=_controlled_script_activity,
                parent_execution_ids={parent_execution_id},
            ),
        ):
            parent_handle = await _start_parent_workflow(
                temporal_env,
                _parent_workflow_with_child_and_downstream(continue_on_failure=False),
                workflow_name="sub-wf-parent-cancel",
                execution_id=parent_execution_id,
                workflow_metadata=_parent_workflow_metadata(parent_execution_id),
            )
            await asyncio.wait_for(script_started.wait(), timeout=10)
            child_handle = temporal_env.client.get_workflow_handle(_child_temporal_workflow_id(parent_execution_id))
            await parent_handle.cancel()
            with pytest.raises(WorkflowFailureError) as parent_failure:
                await asyncio.wait_for(parent_handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
            child_description = await child_handle.describe()

        assert isinstance(parent_failure.value.cause, TemporalCancelledError)
        assert child_description.status is not None
        assert child_description.status.name in {"CANCELED", "CANCELLED"}
        child_executions = [record for record in _CAPTURED_ADDS if getattr(record, "workflow_id", None) == _CHILD_WF_ID]
        assert len(child_executions) == 1
        assert child_executions[0].execution_metadata["parent_execution_id"] == parent_execution_id


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowTimeouts:
    """Verify parent-side Sub-workflow limits and child node timeouts end to end."""

    async def test_subworkflow_node_timeout_ends_child_and_fails_parent_step(self, temporal_env: object) -> None:
        """The parent Sub-workflow node timeout bounds the child workflow execution."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        parent_execution_id = str(uuid4())
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_with_child_and_downstream(continue_on_failure=False, timeout=2),
            workflow_name="sub-wf-node-timeout",
            child_workflow_def=_child_workflow_def_with_script("sleep 30"),
            execution_id=parent_execution_id,
        )

        assert result["status"] == "failed"
        assert "sub_wf_node" in result["failed_activities"]
        assert "Sub-workflow timed out" in result["failed_activities"]["sub_wf_node"]
        assert result["activity_outputs"]["sub_wf_node"]["child_status"] == "failed"
        assert "downstream_script" not in result["completed_activities"]

        child_execution_id = result["activity_outputs"]["sub_wf_node"]["child_execution_id"]
        child_workflow_name = result["activity_outputs"]["sub_wf_node"]["child_workflow_name"]
        child_handle = temporal_env.client.get_workflow_handle(f"{child_workflow_name}-{child_execution_id}")
        terminal_events = [
            event
            async for event in child_handle.fetch_history_events()
            if event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT
        ]
        assert terminal_events

        parent_handle = temporal_env.client.get_workflow_handle(f"sub-wf-node-timeout-{parent_execution_id}")
        child_start_events = [
            event
            async for event in parent_handle.fetch_history_events()
            if event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED
        ]
        assert len(child_start_events) == 1


@pytest.mark.integration
@pytest.mark.asyncio
async def test_child_activity_retry_does_not_retry_subworkflow_invocation(temporal_env: object) -> None:
    """A retryable child activity retries in place while the parent starts one child run."""
    from temporalio.testing import WorkflowEnvironment

    assert isinstance(temporal_env, WorkflowEnvironment)
    parent_execution_id = str(uuid4())
    _HTTP_REQUEST_ATTEMPTS.clear()
    _CAPTURED_ADDS.clear()
    child_def = {
        "schema_version": "2.0.0",
        "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "child_request",
                "type": "http_request",
                "parameters": {"method": "GET", "url": "https://example.test"},
                "settings": {
                    "retry_policy": {
                        "max_retries": 1,
                        "initial_interval": 1,
                        "max_interval": 1,
                        "backoff_coefficient": 1,
                    }
                },
            }
        ],
        "edges": [{"from": "child_trigger", "to": "child_request"}],
    }
    result = await _run_parent_workflow(
        temporal_env,
        workflow_name="sub-wf-child-activity-retry",
        child_workflow_def=child_def,
        execution_id=parent_execution_id,
        http_activity=_retrying_http_activity,
    )

    assert result["status"] == "completed"
    assert result["activity_outputs"]["sub_wf_node"]["child_status"] == "completed"
    assert _HTTP_REQUEST_ATTEMPTS == [1, 2]
    child_executions = [record for record in _CAPTURED_ADDS if getattr(record, "workflow_id", None) == _CHILD_WF_ID]
    assert len(child_executions) == 1

    parent_handle = temporal_env.client.get_workflow_handle(f"sub-wf-child-activity-retry-{parent_execution_id}")
    child_start_events = [
        event
        async for event in parent_handle.fetch_history_events()
        if event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED
    ]
    assert len(child_start_events) == 1

    async def test_child_activity_timeout_is_reported_through_parent(self, temporal_env: object) -> None:
        """A timeout in a child step is available as actionable parent failure detail."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        parent_execution_id = str(uuid4())
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_with_child_and_downstream(continue_on_failure=False, timeout=20),
            workflow_name="sub-wf-child-activity-timeout",
            child_workflow_def=_child_workflow_def_with_script("sleep 5", timeout=1),
            execution_id=parent_execution_id,
        )

        assert result["status"] == "failed"
        error = result["failed_activities"]["sub_wf_node"]
        assert "child step 'child_script' failed" in error
        assert "timed out after 1 seconds" in error
        assert result["activity_outputs"]["sub_wf_node"]["child_status"] == "failed"
        assert "downstream_script" not in result["completed_activities"]

        parent_handle = temporal_env.client.get_workflow_handle(f"sub-wf-child-activity-timeout-{parent_execution_id}")
        child_start_events = [
            event
            async for event in parent_handle.fetch_history_events()
            if event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED
        ]
        assert len(child_start_events) == 1


def _foreach_parent_def() -> dict[str, Any]:
    """Parent: manual trigger -> for_each over two items -> sub_workflow body -> complete."""
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {"id": "loop_node", "type": "loop", "parameters": {"type": "for_each", "items": ["a", "b"]}},
            {
                "id": "sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {},
                },
            },
            {"id": "after_loop", "type": "script", "parameters": {"language": "bash", "code": "echo done"}},
        ],
        "edges": [
            {"from": "trigger", "to": "loop_node"},
            {"from": "loop_node", "to": "sub_wf_node", "from_port": "iterate"},
            {"from": "loop_node", "to": "after_loop", "from_port": "complete"},
        ],
    }


def _recording_session_factory(
    created: list[Any],
) -> Callable[..., contextlib.AbstractAsyncContextManager[_MockSession]]:
    """Mock session factory that records every added object (child Execution rows)."""
    mock_workflow = SimpleNamespace(
        id=_CHILD_WF_ID,
        name="test-child-workflow",
        project_id=_CHILD_PROJECT_ID,
        created_by=_CHILD_CREATED_BY,
        published_version_id=_CHILD_VERSION_ID,
        is_enabled=True,
    )
    mock_version = SimpleNamespace(
        id=_CHILD_VERSION_ID,
        workflow_id=_CHILD_WF_ID,
        version=1,
        workflow_definition=_CHILD_WORKFLOW_DEF,
    )

    class _RecordingMockSession(_MockSession):
        def add(self, obj: object) -> None:
            created.append(obj)

    call_count = 0

    @contextlib.asynccontextmanager
    async def factory() -> AsyncIterator[_MockSession]:
        nonlocal call_count
        call_count += 1
        if call_count % 2 == 0:
            yield _RecordingMockSession(
                exec_results=[None],
                child_workflow=mock_workflow,
                child_version=mock_version,
            )
        else:
            yield _RecordingMockSession()

    return factory


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowForEachLifecycle:
    """Prove the engine dispatches iteration-aware sub-workflow invocations inside a for_each."""

    async def test_for_each_dispatches_distinct_children(self, temporal_env: object) -> None:
        """Two for_each iterations each create a distinct child; lineage keeps the canvas id."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)

        created: list[Any] = []
        setup = SubWorkflowSetupActivity(
            session_factory=_recording_session_factory(created),  # type: ignore[arg-type]
            task_queue=_TASK_QUEUE,
        )
        activities: list[Callable[..., Any]] = [
            manual_trigger,
            subworkflow_trigger,
            execute_script_activity,
            fetch_workflow_runtime_settings,
            loop,
            setup.run,
        ]

        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=activities,
        ):
            svc = TemporalExecutionService(temporal_client=temporal_env.client, task_queue=_TASK_QUEUE)
            start = await svc.start_workflow(
                workflow_def=_foreach_parent_def(),
                workflow_name="sub-wf-foreach",
                trigger_node_id="trigger",
                include_node_results=True,
                execution_id=_PARENT_EXECUTION_ID,
                workflow_metadata=_parent_workflow_metadata(),
            )
            handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
            result: dict[str, Any] = await asyncio.wait_for(handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)

            setup_activity_ids: set[str] = set()
            async for event in handle.fetch_history_events():
                if event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED:
                    scheduled_id = event.activity_task_scheduled_event_attributes.activity_id
                    if scheduled_id.startswith("__internal__setup_sub_workflow_"):
                        setup_activity_ids.add(scheduled_id)

        # The parent waited for both child iterations and completed.
        assert result["status"] == "completed"

        # Each iteration scheduled a distinct setup activity (independently verified via history).
        assert len(setup_activity_ids) == 2

        child_execs = [e for e in created if getattr(e, "execution_metadata", None) is not None]
        child_ids = {e.id for e in child_execs}

        # Each iteration created a distinct child execution (no collision).
        assert len(child_execs) == 2
        assert len(child_ids) == 2

        # The child ids are iteration-aware, not the single non-loop derivation.
        non_loop_id = uuid5(_SUB_WORKFLOW_NAMESPACE, f"{_PARENT_EXECUTION_ID}:sub_wf_node")
        assert non_loop_id not in child_ids

        # Lineage metadata keeps the canvas node id, not the iteration-aware identity.
        for execution in child_execs:
            assert execution.execution_metadata["parent_node_id"] == "sub_wf_node"
