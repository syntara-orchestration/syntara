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
from datetime import timedelta
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast
from unittest.mock import MagicMock
from uuid import UUID, uuid4, uuid5

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Awaitable, Callable, Sequence

    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.authz.evaluator import AuthzEvaluator

import pytest
from sqlalchemy.exc import IntegrityError
from temporalio import activity
from temporalio.api.enums.v1 import EventType
from temporalio.client import WorkflowExecutionDescription, WorkflowFailureError, WorkflowHandle
from temporalio.exceptions import ApplicationError
from temporalio.exceptions import CancelledError as TemporalCancelledError
from temporalio.service import RPCError, RPCStatusCode
from temporalio.worker import Replayer, Worker

from syntara.authz.models.project import Project
from syntara.core.models.user import User
from syntara.workflow_core.models import ActivityName, SubWorkflowOutput
from syntara.workflow_runtime.engines.temporal.activities.converge import converge
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_cancellation_activity import (
    cancel_execution_plane_work_activity,
)
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import (
    execute_bash_script_activity,
    execute_python_script_activity,
)
from syntara.workflow_runtime.engines.temporal.activities.loop import loop
from syntara.workflow_runtime.engines.temporal.activities.manual_trigger import manual_trigger
from syntara.workflow_runtime.engines.temporal.activities.runtime_settings_activity import (
    fetch_workflow_runtime_settings,
)
from syntara.workflow_runtime.engines.temporal.activities.sub_workflow_setup_activity import (
    _MAX_SUB_WORKFLOW_DEPTH,
    _SUB_WORKFLOW_NAMESPACE,
    SubWorkflowSetupActivity,
)
from syntara.workflow_runtime.engines.temporal.activities.subworkflow_trigger import (
    subworkflow_trigger,
)
from syntara.workflow_runtime.engines.temporal.activities.wait_activity import complete_wait
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from syntara.workflow_runtime.engines.temporal.services.activity_sync_registry import (
    get_activity_sync_service,
    set_activity_sync_service,
)
from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import (
    TemporalExecutionService,
)
from syntara.workflows.models.execution import Execution, ExecutionStatus
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion

_CHILD_WF_ID = uuid4()
_CHILD_VERSION_ID = uuid4()
_CHILD_PROJECT_ID = uuid4()
_PARENT_WORKFLOW_ID = uuid4()
_CHILD_CREATED_BY = uuid4()
_PARENT_EXECUTION_ID = str(uuid4())
_PARENT_USER_ID = str(uuid4())

# Feature-local EP real-DB bridge identifiers for the sub-workflow suite.
_BRIDGE_USER_ID = uuid4()
_BRIDGE_WF_ID = uuid4()
_BRIDGE_VER_ID = uuid4()
_REAL_DB: dict[str, Any] = {"factory": None}
_CHILD_HTTP_RETRY_ATTEMPTS: list[int] = []
_WORKER_REPLAY_WAIT_SECONDS = 60


@dataclass
class _ReusableScriptGate:
    started: asyncio.Event = field(default_factory=asyncio.Event)
    release: asyncio.Event = field(default_factory=asyncio.Event)


_CONTROLLED_SCRIPT_GATE = _ReusableScriptGate()
_HTTP_REQUEST_ATTEMPTS: list[int] = []
_TRANSIENT_HTTP_ERROR = "temporary test response failure"

_TASK_QUEUE = "sub-wf-integration"
_WORKFLOW_RESULT_TIMEOUT = 30
_HOLD_CHILD_SCRIPT = "echo hold-for-nested-cancellation-test"

import tests.fixtures.fake_execution_plane as _fake_ep  # noqa: E402


def _script_code_from_payload(payload: dict[str, Any]) -> str:
    """Extract the script code the fake EP is about to run (mirror of the fixture)."""
    if "invocation" in payload:
        return str(payload["invocation"]["inputs"].get("code") or "")
    return str(payload.get("input_config", {}).get("code") or "")


class _ScriptObserver:
    """Feature-local fake-EP interceptor for the sub-workflow suite.

    Records every *raw* EP script submission attempt and, for selected codes,
    holds the EP work genuinely in flight (before the script runs) so a
    cancellation reaches in-flight work rather than a merely-withheld callback.
    Raw submissions are intentionally kept distinct from child-workflow starts,
    unique EP work items and persisted ActivityExecution rows, so the harness's
    work_item_id dedup cannot mask a production replay/duplicate-dispatch regression.
    """

    def __init__(self) -> None:
        self.submissions: list[str] = []  # one entry per raw EP submission attempt
        self._started: dict[str, asyncio.Event] = {}
        self._release: dict[str, asyncio.Event] = {}

    def gate(self, code: str) -> tuple[asyncio.Event, asyncio.Event]:
        """Register a hold gate for a script code; returns (started, release)."""
        started, release = asyncio.Event(), asyncio.Event()
        self._started[code] = started
        self._release[code] = release
        return started, release

    def submission_count(self, code: str) -> int:
        return sum(1 for c in self.submissions if c == code)


@pytest.fixture
def script_observer(monkeypatch: pytest.MonkeyPatch) -> _ScriptObserver:
    """Install the feature-local fake-EP script interceptor for this test."""
    observer = _ScriptObserver()
    original = _fake_ep.execute_fixture_script

    async def _observed(payload: dict[str, Any]) -> tuple[dict[str, Any], str]:
        code = _script_code_from_payload(payload)
        observer.submissions.append(code)
        started = observer._started.get(code)
        release = observer._release.get(code)
        if started is not None and release is not None:
            started.set()
            await release.wait()  # hold EP work in flight before the script runs
        return await original(payload)

    monkeypatch.setattr(_fake_ep, "execute_fixture_script", _observed)
    return observer


@pytest.fixture
def _ep_cancellation_acknowledged(monkeypatch: pytest.MonkeyPatch) -> None:
    """Acknowledge EP bulk-cancellation in-process (feature-local).

    The in-process harness runs no EP service, so the production cancellation
    cleanup activity's HTTP client is replaced with an async no-op. The genuine
    cancellation path -- orchestrator node-task cancellation -- is exercised
    unchanged; only the best-effort EP network call is stubbed, exactly as the
    repository already does for EP deletion via ``ep_deletion_acknowledged``.
    """
    from unittest.mock import AsyncMock

    import syntara.execution_plane.cancellation as _cancellation

    client = AsyncMock()
    client.__aenter__.return_value = client
    client.cancel_work_items.return_value = None
    monkeypatch.setattr(_cancellation, "ExecutionPlaneHttpClient", lambda *_a, **_k: client)


def _count_activity_scheduled_events(history: list[Any], activity_id: str) -> int:
    """Count Temporal scheduled events for one activity ID in a workflow history."""
    return sum(
        event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
        and event.activity_task_scheduled_event_attributes.activity_id == activity_id
        for event in history
    )


@activity.defn(name=ActivityName.HTTP_REQUEST)
async def _retrying_child_http_activity(
    _input_config: dict[str, Any],
    _output_config: dict[str, str] | None,
) -> dict[str, Any]:
    """Fail once then succeed to prove child-node retry does not restart its parent call."""
    _CHILD_HTTP_RETRY_ATTEMPTS.append(1)
    if len(_CHILD_HTTP_RETRY_ATTEMPTS) == 1:
        error_message = "transient child HTTP failure"
        raise ApplicationError(error_message, non_retryable=False)
    return {"output": {"status_code": 200, "body": {"ok": True}}}


@activity.defn(name=ActivityName.WAIT)
async def _worker_replay_wait_activity(
    _input_config: dict[str, Any],
    _output_config: dict[str, str] | None,
) -> dict[str, Any]:
    """Complete the wait activity while its durable workflow timer stays pending."""
    return {"output": {"status": "completed"}}


async def _wait_for_temporal_event(handle: WorkflowHandle[Any, Any], event_type: int) -> None:
    """Poll history until the requested event is recorded."""

    async def wait_until_event_is_recorded() -> None:
        while True:
            try:
                events = [event async for event in handle.fetch_history_events()]
            except RPCError as exc:
                if exc.status != RPCStatusCode.NOT_FOUND:
                    raise
                await asyncio.sleep(0.05)
                continue
            if any(event.event_type == event_type for event in events):
                return
            await asyncio.sleep(0.05)

    await asyncio.wait_for(wait_until_event_is_recorded(), timeout=10)


class _DenyThirdInvocationEvaluator:
    """Allow the first two levels, then deny the grandchild invocation."""

    def __init__(self) -> None:
        self.invocation_count = 0

    def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def health(self) -> bool:
        return True

    def evaluate(self, _authz_input: dict[str, Any]) -> dict[str, Any]:
        self.invocation_count += 1
        if self.invocation_count == 3:
            return {"allow": False, "deny": True, "denied_by": "grandchild-deny", "denial_reason": "policy_deny"}
        return {"allow": True, "deny": False, "matched_policy": "nested-test-allow"}


@activity.defn(name=ActivityName.CANCEL_APPROVAL)
async def _noop_cancel_approval_activity(_execution_id: str) -> dict[str, Any]:
    return {}


@activity.defn(name=ActivityName.CANCEL_AGENTIC)
async def _noop_cancel_agentic_activity(
    _execution_id: str,
    _node_id: str | None = None,
    _reason: str = "Workflow cancelled",
) -> dict[str, Any]:
    return {}


_CHILD_WORKFLOW_DEF: dict[str, Any] = {
    "name": "child",
    "schema_version": "2.1.0",
    "triggers": [
        {"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}},
    ],
    "nodes": [
        {
            "id": "child_script",
            "type": "script_bash",
            "parameters": {"code": "echo child_executed"},
        },
    ],
    "edges": [
        {"from": "child_trigger", "to": "child_script"},
    ],
}

_FAILING_CHILD_WORKFLOW_DEF: dict[str, Any] = {
    "name": "child",
    "schema_version": "2.1.0",
    "triggers": [
        {"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}},
    ],
    "nodes": [
        {
            "id": "child_script",
            "type": "script_bash",
            "parameters": {"code": "exit 1"},
        },
    ],
    "edges": [
        {"from": "child_trigger", "to": "child_script"},
    ],
}


def _parent_workflow_def() -> dict[str, Any]:
    """Build the parent workflow definition with a sub_workflow node."""
    return {
        "name": "parent",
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


def _recursive_child_workflow_def() -> dict[str, Any]:
    """Build a child definition that recursively invokes its own published entry point."""
    return {
        "name": "child",
        "schema_version": "2.0.0",
        "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "nested_sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {},
                },
            },
        ],
        "edges": [{"from": "child_trigger", "to": "nested_sub_wf_node"}],
    }


def _composed_child_workflow_def(
    next_child_id: str | None,
    *,
    fail_leaf: bool = False,
    leaf_script_code: str | None = None,
) -> dict[str, Any]:
    """Build one workflow in a nested chain, returning a marker from its child."""
    schema = {
        "type": "object",
        "properties": {"marker": {"type": "string"}},
        "required": ["marker"],
    }
    trigger_parameters = {
        "input_schema": schema,
        "output_schema": schema,
        "output_mapping": {},
    }
    if next_child_id is None:
        if fail_leaf:
            trigger_parameters["output_mapping"] = {"marker": "${child_script.stdout_json.marker}"}
            script_type, script_parameters = "script_bash", {"code": "exit 1"}
        elif leaf_script_code is not None:
            trigger_parameters["output_mapping"] = {"marker": "${child_script.stdout_json.marker}"}
            script_type, script_parameters = "script_bash", {"code": leaf_script_code}
        else:
            trigger_parameters["output_mapping"] = {"marker": "${child_script.stdout_json.marker}"}
            script_type, script_parameters = (
                "script_python",
                {
                    "code": 'import json\nprint(json.dumps({"marker": "${child_trigger.marker}"}))',
                },
            )
        nodes = [{"id": "child_script", "type": script_type, "parameters": script_parameters}]
        edges = [{"from": "child_trigger", "to": "child_script"}]
    else:
        trigger_parameters["output_mapping"] = {"marker": "${call_child.outputs.marker}"}
        nodes = [
            {
                "id": "call_child",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": next_child_id,
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {"marker": "${child_trigger.marker}"},
                },
            },
        ]
        edges = [{"from": "child_trigger", "to": "call_child"}]

    return {
        "schema_version": "2.1.0",
        "name": "child",
        "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": trigger_parameters}],
        "nodes": nodes,
        "edges": edges,
    }


def _nested_parent_workflow_def(
    child_workflow_id: str,
    *,
    continue_on_failure: bool = False,
    consume_output: bool = True,
) -> dict[str, Any]:
    """Build a parent that consumes the output returned through a three-level child chain."""
    call_a: dict[str, Any] = {
        "id": "call_a",
        "type": "sub_workflow",
        "parameters": {
            "workflow_id": child_workflow_id,
            "trigger_node_id": "child_trigger",
            "input_mapping": {"marker": "from-parent"},
        },
    }
    if continue_on_failure:
        call_a["settings"] = {"continue_on_failure": True}
    downstream_code = (
        'import json\nprint(json.dumps({"marker": "${call_a.outputs.marker}"}))'
        if consume_output
        else "print('downstream-ran')"
    )
    return {
        "name": "parent",
        "schema_version": "2.1.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            call_a,
            {
                "id": "consume_nested",
                "type": "script_python",
                "parameters": {
                    "code": downstream_code,
                },
            },
        ],
        "edges": [
            {"from": "trigger", "to": "call_a"},
            {"from": "call_a", "to": "consume_nested"},
        ],
    }


class _MockExecResult:
    """Mock for SQLModel exec() return value."""

    def __init__(self, value: object) -> None:
        self._value = value

    def first(self) -> object:
        """Return the stored value."""
        return self._value

    def all(self) -> list[object]:
        """Return list-shaped results for the authorization resolver test fake."""
        if self._value is None:
            return []
        if isinstance(self._value, list):
            return self._value
        return [self._value]


# Records every object the setup activity would persist, so a test
# can assert the child Execution's created_by (DB-persisted initiator identity).
_CAPTURED_ADDS: list[Any] = []


# --- Feature-local EP real-DB bridge -----------------------------------------
# The EP script dispatch activity resolves Execution.project_id/workflow_id from
# the real test DB (temporal_env repoints AsyncSessionLocal at test_db_session_factory).
# This module drives the sub-workflow setup through in-memory mock sessions, so the
# child Execution rows it creates never reach that DB. The bridge mirrors each child
# Execution (plus its FK parents and its parent Execution) into the real DB on commit,
# so EP dispatch and completion resolve them. In-memory child-def resolution and the
# _CAPTURED_ADDS assertions are left unchanged.
def _as_uuid(value: object) -> UUID:
    return value if isinstance(value, UUID) else UUID(str(value))


async def _bridge_ensure_user(session: AsyncSession, user_id: UUID | str) -> None:
    uid = _as_uuid(user_id)
    if await session.get(User, uid) is None:
        session.add(User(id=uid, username=f"bridge-{uid.hex}", first_name="bridge"))
        await session.flush()


async def _bridge_ensure_project(session: AsyncSession, project_id: UUID | str) -> None:
    pid = _as_uuid(project_id)
    if await session.get(Project, pid) is None:
        session.add(Project(id=pid, name=f"bridge-project-{pid.hex[:12]}"))
        await session.flush()


async def _bridge_ensure_workflow(session: AsyncSession, workflow_id: UUID | str, mock_wf: object) -> None:
    wid = _as_uuid(workflow_id)
    if await session.get(Workflow, wid) is not None:
        return
    created_by = getattr(mock_wf, "created_by", None) or _BRIDGE_USER_ID
    project_id = getattr(mock_wf, "project_id", None) or _CHILD_PROJECT_ID
    name = getattr(mock_wf, "name", None) or f"bridge-wf-{wid.hex[:12]}"
    await _bridge_ensure_user(session, created_by)
    await _bridge_ensure_project(session, project_id)
    session.add(Workflow(id=wid, name=name, created_by=_as_uuid(created_by), project_id=_as_uuid(project_id)))
    await session.flush()


async def _bridge_ensure_version(
    session: AsyncSession, version_id: UUID | str, workflow_id: UUID | str, mock_ver: object
) -> None:
    vid = _as_uuid(version_id)
    if await session.get(WorkflowVersion, vid) is not None:
        return
    definition = getattr(mock_ver, "workflow_definition", None) or {
        "schema_version": "2.1.0",
        "name": "child",
        "triggers": [],
        "nodes": [],
        "edges": [],
    }
    number = getattr(mock_ver, "version", None) or 1
    session.add(
        WorkflowVersion(
            id=vid,
            workflow_id=_as_uuid(workflow_id),
            version=number,
            schema_version="2.1.0",
            workflow_definition=definition,
            created_by=_BRIDGE_USER_ID,
        )
    )
    await session.flush()


async def _bridge_ensure_execution(
    session: AsyncSession,
    execution_id: UUID | str,
    *,
    workflow_id: UUID,
    version_id: UUID,
    project_id: UUID | str,
    created_by: UUID | str,
    status: ExecutionStatus,
) -> None:
    eid = _as_uuid(execution_id)
    if await session.get(Execution, eid) is not None:
        return
    await _bridge_ensure_user(session, created_by)
    session.add(
        Execution(
            id=eid,
            workflow_id=workflow_id,
            workflow_version_id=version_id,
            project_id=_as_uuid(project_id),
            created_by=_as_uuid(created_by),
            updated_by=_as_uuid(created_by),
            status=status,
            temporal_workflow_id=f"bridge-{eid.hex[:12]}",
        )
    )
    await session.flush()


async def _bridge_persist_execution(execution: Execution, wf_map: dict[str, Any], ver_map: dict[str, Any]) -> None:
    """Mirror one child Execution (+ FK parents + parent Execution) into the real DB."""
    if _REAL_DB["factory"] is None:
        return
    status = getattr(execution, "status", None) or ExecutionStatus.RUNNING
    created_by = getattr(execution, "created_by", None) or _BRIDGE_USER_ID
    workflow_id = _as_uuid(execution.workflow_id)
    version_id = _as_uuid(execution.workflow_version_id)
    project_id = getattr(execution, "project_id", None) or _CHILD_PROJECT_ID
    # Race-safe: concurrent siblings may insert a shared Workflow/Version/User
    # simultaneously; on IntegrityError the losing writer retries and finds the
    # committed rows. This keeps the setup activity's commit succeeding (no
    # Temporal retry, so the child Execution is never captured twice).
    for _attempt in range(3):
        try:
            async with _REAL_DB["factory"]() as session:
                if await session.get(Execution, _as_uuid(execution.id)) is not None:
                    return
                await _bridge_ensure_workflow(session, workflow_id, wf_map.get(str(workflow_id)))
                await _bridge_ensure_version(session, version_id, workflow_id, ver_map.get(str(version_id)))
                await _bridge_ensure_execution(
                    session,
                    execution.id,
                    workflow_id=workflow_id,
                    version_id=version_id,
                    project_id=project_id,
                    created_by=created_by,
                    status=status,
                )
                await session.commit()
            return
        except IntegrityError:
            continue


async def _bridge_seed_parent_execution(
    execution_id: UUID | str, workflow_def: dict[str, Any], metadata: object
) -> None:
    """Seed the top-level parent Execution with its REAL definition.

    Parent-script completion resolution loads Execution.workflow_version and
    validates the stored definition to find the running node, so the parent
    Execution must carry the actual parent workflow definition (not a stub).
    """
    if _REAL_DB["factory"] is None:
        return
    project_id: Any = _CHILD_PROJECT_ID
    if isinstance(metadata, dict):
        workflow_context = metadata.get("workflow_context") or {}
        candidate = (workflow_context.get("workflow") or {}).get("project_id")
        if candidate:
            project_id = candidate
    schema_version = workflow_def.get("schema_version", "2.1.0") if isinstance(workflow_def, dict) else "2.1.0"
    async with _REAL_DB["factory"]() as session:
        eid = _as_uuid(execution_id)
        if await session.get(Execution, eid) is not None:
            return
        await _bridge_ensure_user(session, _BRIDGE_USER_ID)
        await _bridge_ensure_project(session, project_id)
        wf_id, ver_id = uuid4(), uuid4()
        session.add(
            Workflow(
                id=wf_id,
                name=f"bridge-parent-{wf_id.hex[:12]}",
                created_by=_BRIDGE_USER_ID,
                project_id=_as_uuid(project_id),
            )
        )
        await session.flush()
        session.add(
            WorkflowVersion(
                id=ver_id,
                workflow_id=wf_id,
                version=1,
                schema_version=schema_version,
                workflow_definition=workflow_def,
                created_by=_BRIDGE_USER_ID,
            )
        )
        await session.flush()
        session.add(
            Execution(
                id=eid,
                workflow_id=wf_id,
                workflow_version_id=ver_id,
                project_id=_as_uuid(project_id),
                created_by=_BRIDGE_USER_ID,
                updated_by=_BRIDGE_USER_ID,
                status=ExecutionStatus.RUNNING,
                temporal_workflow_id=f"bridge-parent-{eid.hex[:12]}",
            )
        )
        await session.commit()


@pytest.fixture(autouse=True)
async def _ep_real_db_bridge(
    test_db_session_factory: async_sessionmaker[AsyncSession], monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[None]:
    """Expose the real test DB to the EP bridge, seed FK parents, and mirror the parent Execution."""
    _REAL_DB["factory"] = test_db_session_factory
    async with test_db_session_factory() as session:
        await _bridge_ensure_user(session, _BRIDGE_USER_ID)
        await _bridge_ensure_user(session, _CHILD_CREATED_BY)
        await _bridge_ensure_user(session, _PARENT_USER_ID)
        await _bridge_ensure_project(session, _CHILD_PROJECT_ID)
        await session.commit()

    original_start = TemporalExecutionService.start_workflow

    async def _start_workflow_with_parent_seed(
        self: TemporalExecutionService, *args: object, **kwargs: object
    ) -> object:
        workflow_def = kwargs.get("workflow_def") if "workflow_def" in kwargs else (args[0] if args else None)
        execution_id = kwargs.get("execution_id")
        if isinstance(workflow_def, dict) and isinstance(execution_id, str):
            await _bridge_seed_parent_execution(execution_id, workflow_def, kwargs.get("workflow_metadata"))
        return await cast("Callable[..., Awaitable[object]]", original_start)(self, *args, **kwargs)

    monkeypatch.setattr(TemporalExecutionService, "start_workflow", _start_workflow_with_parent_seed)
    try:
        yield
    finally:
        _REAL_DB["factory"] = None


def _captured_child_execution_ids(parent_execution_id: str) -> set[UUID]:
    """Return captured child IDs for one parent, ignoring other background executions."""
    child_execution_ids: set[UUID] = set()
    for record in _CAPTURED_ADDS:
        metadata = getattr(record, "execution_metadata", None)
        execution_id = getattr(record, "id", None)
        if (
            isinstance(metadata, dict)
            and metadata.get("parent_execution_id") == parent_execution_id
            and isinstance(execution_id, UUID)
        ):
            child_execution_ids.add(execution_id)
    return child_execution_ids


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
        self._workflow_resolution_started = False
        self._pending_execs: list[Any] = []
        self._wf_map: dict[str, Any] = (
            {str(getattr(child_workflow, "id", "")): child_workflow} if child_workflow is not None else {}
        )
        self._ver_map: dict[str, Any] = (
            {str(getattr(child_version, "id", "")): child_version} if child_version is not None else {}
        )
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
            self._workflow_resolution_started = True
            return self._child_workflow
        if model_name == "WorkflowVersion" and str(_id) == str(_CHILD_VERSION_ID):
            return self._child_version
        if model_name == "WorkflowVersion" and str(_id) in self._child_versions:
            return self._child_versions[str(_id)]
        if model_name == "Execution" and (
            str(_id) == _PARENT_EXECUTION_ID
            or str(_id) in self._parent_execution_ids
            or self._workflow_resolution_started
        ):
            return SimpleNamespace(project_id=_CHILD_PROJECT_ID, workflow_id=_PARENT_WORKFLOW_ID)
        return None

    def add(self, _obj: object) -> None:
        """Record for assertions and queue Executions for real-DB write-through."""
        _CAPTURED_ADDS.append(_obj)
        if isinstance(_obj, Execution):
            self._pending_execs.append(_obj)

    async def commit(self) -> None:
        """Mirror queued child Executions into the real test DB (EP dispatch needs them)."""
        pending, self._pending_execs = self._pending_execs, []
        for execution in pending:
            await _bridge_persist_execution(execution, self._wf_map, self._ver_map)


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
    script_activity: Callable[..., Any] | None = None,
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
    script_activities = (
        [execute_python_script_activity, execute_bash_script_activity]
        if script_activity is None
        else _script_activity_wrappers(script_activity)
    )
    activities: list[Callable[..., Any]] = [
        manual_trigger,
        subworkflow_trigger,
        *script_activities,
        cancel_execution_plane_work_activity,
        converge,
        fetch_workflow_runtime_settings,
        setup.run,
        _noop_cancel_approval_activity,
        _noop_cancel_agentic_activity,
    ]
    if http_activity is not None:
        activities.append(http_activity)
    return activities


class _ChildMapSession(_MockSession):
    """Resolve any of several child workflows in a single parent execution test."""

    def __init__(self, workflows: dict[str, object], versions: dict[str, object]) -> None:
        super().__init__()
        self._workflows = workflows
        self._versions = versions
        self._wf_map = dict(workflows)
        self._ver_map = dict(versions)

    async def get(self, model: type, _id: object) -> object | None:
        model_name = model.__name__
        record_id = str(_id)
        if model_name == "Workflow":
            self._workflow_resolution_started = True
            return self._workflows.get(record_id)
        if model_name == "WorkflowVersion":
            return self._versions.get(record_id)
        if model_name == "Execution":
            if self._workflow_resolution_started:
                return SimpleNamespace(project_id=_CHILD_PROJECT_ID, workflow_id=_PARENT_WORKFLOW_ID)
            return None
        if model_name == "User":
            return SimpleNamespace(id=UUID(_PARENT_USER_ID), is_enabled=True, labels=[], authz_metadata={})
        return None


def _child_workflow_record(
    workflow_id: str,
    name: str,
    workflow_def: dict[str, Any],
    *,
    project_id: UUID = _CHILD_PROJECT_ID,
) -> tuple[Any, Any]:
    workflow_uuid = UUID(workflow_id)
    version_id = uuid4()
    workflow = SimpleNamespace(
        id=workflow_uuid,
        name=name,
        project_id=project_id,
        created_by=_CHILD_CREATED_BY,
        published_version_id=version_id,
        is_enabled=True,
    )
    version = SimpleNamespace(
        id=version_id,
        workflow_id=workflow_uuid,
        version=1,
        workflow_definition=workflow_def,
    )
    return workflow, version


def _build_activities_for_children(
    child_records: dict[str, tuple[Any, Any]],
    *,
    evaluator: AuthzEvaluator | None = None,
) -> Sequence[Callable[..., Any]]:
    workflows = {workflow_id: records[0] for workflow_id, records in child_records.items()}
    versions = {str(records[1].id): records[1] for records in child_records.values()}

    @contextlib.asynccontextmanager
    async def factory() -> AsyncIterator[_MockSession]:
        yield _ChildMapSession(workflows, versions)

    setup = SubWorkflowSetupActivity(
        session_factory=factory,  # type: ignore[arg-type]
        task_queue=_TASK_QUEUE,
        evaluator=evaluator,
    )
    return [
        manual_trigger,
        subworkflow_trigger,
        execute_python_script_activity,
        execute_bash_script_activity,
        cancel_execution_plane_work_activity,
        converge,
        fetch_workflow_runtime_settings,
        setup.run,
    ]


def _parent_workflow_def_with_sibling_children(
    child_ids: dict[str, str],
    *,
    sequential: bool,
) -> dict[str, Any]:
    """Build two sibling Sub-workflow calls with distinct inputs and configurable order."""
    node_ids = ["call_alpha", "call_beta"]
    nodes = [
        {
            "id": node_id,
            "type": "sub_workflow",
            "parameters": {
                "workflow_id": child_ids[node_id],
                "trigger_node_id": "child_trigger",
                "input_mapping": {"marker": node_id.removeprefix("call_")},
            },
        }
        for node_id in node_ids
    ]
    edges = (
        [{"from": "trigger", "to": node_ids[0]}, {"from": node_ids[0], "to": node_ids[1]}]
        if sequential
        else [
            *[{"from": "trigger", "to": node_id} for node_id in node_ids],
            {"from": node_ids[0], "to": "join_children"},
            {"from": node_ids[1], "to": "join_children"},
            {"from": "join_children", "to": "after_children"},
        ]
    )
    if not sequential:
        nodes.extend(
            [
                {"id": "join_children", "type": "converge", "parameters": {}},
                {
                    "id": "after_children",
                    "type": "script_bash",
                    "parameters": {"code": "echo fanout joined"},
                },
            ]
        )
    return {
        "name": "parent",
        "schema_version": "2.1.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": nodes,
        "edges": edges,
    }


def _child_workflow_def_with_declared_outputs() -> dict[str, Any]:
    """Child workflow that maps nested public outputs from a script result."""
    return {
        "name": "child",
        "schema_version": "2.1.0",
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
                "type": "script_python",
                "parameters": {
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


def _child_workflow_def_after_removing_release_url() -> dict[str, Any]:
    """A compatible child implementation change that no longer declares ``release.url``."""
    return {
        "name": "child",
        "schema_version": "2.1.0",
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
                                "properties": {"labels": {"type": "array", "items": {"type": "string"}}},
                                "required": ["labels"],
                                "additionalProperties": False,
                            }
                        },
                        "required": ["release"],
                        "additionalProperties": False,
                    },
                    "output_mapping": {"release.labels": "${child_script.stdout_json.labels}"},
                },
            }
        ],
        "nodes": [
            {
                "id": "child_script",
                "type": "script_python",
                "parameters": {
                    "code": (
                        "import json\n"
                        "print(json.dumps({'url': 'https://example.test/release', "
                        "'labels': ['stable', 'linux']}))"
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
                "type": "script_python",
                "parameters": {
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
        "type": "script_bash",
        "parameters": {"code": code},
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
                "type": "script_bash",
                "parameters": {"code": code},
            }
        ],
        "edges": [{"from": "child_trigger", "to": "child_script"}],
    }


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


def _script_activity_wrappers(handler: Callable[..., Any]) -> list[Callable[..., Any]]:
    """Adapt focused test handlers to the current Python and Bash activity contracts."""

    @activity.defn(name=ActivityName.SCRIPT_PYTHON)
    async def _python_script_activity(
        input_config: dict[str, Any],
        output_config: dict[str, str] | None,
        _execution_id: str,
        _canvas_node_id: str,
    ) -> dict[str, Any]:
        return await handler(input_config, output_config)

    @activity.defn(name=ActivityName.SCRIPT_BASH)
    async def _bash_script_activity(
        input_config: dict[str, Any],
        output_config: dict[str, str] | None,
        _execution_id: str,
        _canvas_node_id: str,
    ) -> dict[str, Any]:
        return await handler(input_config, output_config)

    return [_python_script_activity, _bash_script_activity]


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
        "name": "parent",
        "schema_version": "2.1.0",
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
                "type": "script_python",
                "parameters": {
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
    child_records: dict[str, tuple[Any, Any]] | None = None,
    evaluator: AuthzEvaluator | None = None,
    input_data: dict[str, Any] | None = None,
    execution_id: str = _PARENT_EXECUTION_ID,
    http_activity: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Start a parent workflow and return its raw result."""
    from temporalio.testing import WorkflowEnvironment

    assert isinstance(temporal_env, WorkflowEnvironment)
    activities = (
        _build_activities_for_children(child_records, evaluator=evaluator)
        if child_records is not None
        else _build_activities(
            child_def=child_workflow_def,
            http_activity=http_activity,
            parent_execution_ids={execution_id},
        )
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
                "type": "script_bash",
                "parameters": {"code": "downstream-ran"},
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

    async def test_completed_parent_history_replays_without_duplicate_child_start(self, temporal_env: object) -> None:
        """Replay after child completion preserves the result without rerunning setup or the child."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        parent_execution_id = str(uuid4())
        release_url = "https://example.test/release"
        child_workflow_def = _child_workflow_def_with_declared_outputs()
        downstream_code = (
            'import json, sys\nsys.stdout.write(json.dumps({"release_url": "${sub_wf_node.outputs.release.url}"}))'
        )
        parent_definition = _parent_workflow_def_with_downstream(downstream_code)

        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=_build_activities(child_def=child_workflow_def),
        ):
            start = await TemporalExecutionService(
                temporal_client=temporal_env.client,
                task_queue=_TASK_QUEUE,
            ).start_workflow(
                workflow_def=parent_definition,
                workflow_name=f"sub-wf-replay-{uuid4().hex[:8]}",
                trigger_node_id="trigger",
                include_node_results=True,
                execution_id=parent_execution_id,
                workflow_metadata=_parent_workflow_metadata(parent_execution_id),
            )
            handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
            result: dict[str, Any] = await asyncio.wait_for(handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
            history = await handle.fetch_history()
            parent_events = [event async for event in handle.fetch_history_events()]

        child_start_events = [
            event
            for event in parent_events
            if event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED
        ]
        expected_child_execution_id = uuid5(_SUB_WORKFLOW_NAMESPACE, f"{parent_execution_id}:sub_wf_node")
        assert result["status"] == "completed", result.get("failed_activities")
        assert "downstream_script" in result["completed_activities"]
        public_output = SubWorkflowOutput.model_validate(result["activity_outputs"]["sub_wf_node"])
        assert public_output.outputs == {
            "release": {"url": release_url, "labels": ["stable", "linux"]},
        }
        assert result["activity_outputs"]["downstream_script"]["stdout_json"]["release_url"] == release_url
        assert len(child_start_events) == 1
        assert _captured_child_execution_ids(parent_execution_id) == {expected_child_execution_id}

        await Replayer(workflows=[OrchestratorWorkflow]).replay_workflow(history)

        assert _captured_child_execution_ids(parent_execution_id) == {expected_child_execution_id}

    async def test_parent_replay_after_child_completion_before_continuation(self, temporal_env: object) -> None:
        """A replay at the child-close boundary preserves the child result and pending parent path."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        parent_execution_id = str(uuid4())
        child_definition = _child_workflow_def_with_declared_outputs()
        parent_definition = _parent_workflow_def_with_downstream()
        parent_definition["nodes"].insert(
            1,
            {
                "id": "parent_hold",
                "type": "wait",
                "parameters": {"duration": _WORKER_REPLAY_WAIT_SECONDS},
            },
        )
        parent_definition["edges"] = [
            {"from": "trigger", "to": "sub_wf_node"},
            {"from": "sub_wf_node", "to": "parent_hold"},
            {"from": "parent_hold", "to": "downstream_script"},
        ]
        activities: list[Callable[..., Any]] = [
            *_build_activities(child_def=child_definition),
            _worker_replay_wait_activity,
            complete_wait,
        ]
        sync_service = MagicMock()
        sync_service.temporal_client = temporal_env.client
        previous_sync_service = get_activity_sync_service()
        set_activity_sync_service(sync_service)
        try:
            with temporal_env.auto_time_skipping_disabled():
                async with Worker(
                    temporal_env.client,
                    task_queue=_TASK_QUEUE,
                    workflows=[OrchestratorWorkflow],
                    activities=activities,
                    max_cached_workflows=0,
                ):
                    start = await TemporalExecutionService(
                        temporal_client=temporal_env.client,
                        task_queue=_TASK_QUEUE,
                    ).start_workflow(
                        workflow_def=parent_definition,
                        workflow_name=f"sub-wf-boundary-replay-{uuid4().hex[:8]}",
                        trigger_node_id="trigger",
                        include_node_results=True,
                        execution_id=parent_execution_id,
                        workflow_metadata=_parent_workflow_metadata(parent_execution_id),
                    )
                    parent_handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
                    await _wait_for_temporal_event(parent_handle, EventType.EVENT_TYPE_TIMER_STARTED)
                    child_execution = next(
                        record
                        for record in _CAPTURED_ADDS
                        if getattr(record, "id", None)
                        == uuid5(
                            _SUB_WORKFLOW_NAMESPACE,
                            f"{parent_execution_id}:sub_wf_node",
                        )
                    )
                    child_handle = temporal_env.client.get_workflow_handle(child_execution.temporal_workflow_id)
                    child_result: dict[str, Any] = await asyncio.wait_for(
                        child_handle.result(),
                        timeout=_WORKFLOW_RESULT_TIMEOUT,
                    )
                    assert child_result["status"] == "completed"

                    partial_history = await parent_handle.fetch_history()
                    partial_events = [event async for event in parent_handle.fetch_history_events()]
                    child_start_events = [
                        event
                        for event in partial_events
                        if event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED
                    ]
                    assert _count_activity_scheduled_events(partial_events, "downstream_script") == 0
                    assert len(child_start_events) == 1
                    assert _captured_child_execution_ids(parent_execution_id) == {child_execution.id}
                    await Replayer(workflows=[OrchestratorWorkflow]).replay_workflow(partial_history)
                    assert _captured_child_execution_ids(parent_execution_id) == {child_execution.id}

                    await parent_handle.cancel()
                    with pytest.raises(WorkflowFailureError) as parent_failure:
                        await asyncio.wait_for(parent_handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
                    assert isinstance(parent_failure.value.cause, TemporalCancelledError)
        finally:
            set_activity_sync_service(previous_sync_service)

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

        Asserts the actual persisted Execution object (created_by /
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
            "failed_activity_inputs",
            "failed_activity_occurrences",
            "completed_activities",
            "completed_nodes",
            "detached_nodes",
            "failed_activities",
            "cancelled_activities",
        }
        assert result["detached_nodes"] == []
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

    async def test_parent_fails_actionably_when_published_child_removes_consumed_output(
        self,
        temporal_env: object,
    ) -> None:
        """A stale parent expression fails when the new child contract no longer declares its field."""
        downstream_code = (
            'import json, sys\nsys.stdout.write(json.dumps({"release_url": "${sub_wf_node.outputs.release.url}"}))'
        )
        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_downstream(downstream_code),
            workflow_name="sub-wf-output-contract-removed-field",
            child_workflow_def=_child_workflow_def_after_removing_release_url(),
        )

        assert result["status"] == "failed"
        assert "sub_wf_node" in result["completed_activities"]
        assert result["activity_outputs"]["sub_wf_node"]["outputs"] == {
            "release": {"labels": ["stable", "linux"]},
        }
        assert "downstream_script" in result["failed_activities"]
        assert "url" in result["failed_activities"]["downstream_script"]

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
        "name": "parent",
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
        "name": "parent",
        "schema_version": "2.1.0",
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
                "type": "script_bash",
                "parameters": {"code": "echo should_not_run"},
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
        "name": "parent",
        "schema_version": "2.1.0",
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
                "type": "script_bash",
                "parameters": {"code": "echo ran_after_failure"},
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
    """Enforce the configured runtime nesting boundary without creating overflow children."""

    async def test_maximum_supported_depth_starts_the_last_allowed_child(self, temporal_env: object) -> None:
        _CAPTURED_ADDS.clear()
        metadata = _parent_workflow_metadata()
        metadata["sub_workflow_depth"] = _MAX_SUB_WORKFLOW_DEPTH - 1

        result = await _run_parent_workflow(
            temporal_env,
            workflow_name="sub-wf-depth-last-allowed",
            workflow_metadata=metadata,
        )

        assert result["status"] == "completed"
        children = [entry for entry in _CAPTURED_ADDS if getattr(entry, "workflow_id", None) == _CHILD_WF_ID]
        assert len(children) == 1
        assert children[0].execution_metadata["sub_workflow_depth"] == _MAX_SUB_WORKFLOW_DEPTH

    async def test_invocation_beyond_maximum_fails_before_a_child_execution_is_started(
        self,
        temporal_env: object,
    ) -> None:
        _CAPTURED_ADDS.clear()
        metadata = _parent_workflow_metadata()
        metadata["sub_workflow_depth"] = _MAX_SUB_WORKFLOW_DEPTH

        result = await _run_parent_workflow(
            temporal_env,
            workflow_name="sub-wf-depth-guard",
            workflow_metadata=metadata,
        )

        assert result["status"] == "failed"
        assert "sub_wf_node" in result["failed_activities"]
        assert (
            f"requested depth {_MAX_SUB_WORKFLOW_DEPTH + 1}, maximum depth {_MAX_SUB_WORKFLOW_DEPTH}"
            in result["failed_activities"]["sub_wf_node"]
        )
        assert _CAPTURED_ADDS == []

    async def test_recursive_reference_stops_at_the_limit_without_an_overflow_child(
        self,
        temporal_env: object,
    ) -> None:
        _CAPTURED_ADDS.clear()

        result = await _run_parent_workflow(
            temporal_env,
            workflow_name="sub-wf-recursive-depth-guard",
            child_workflow_def=_recursive_child_workflow_def(),
        )

        assert result["status"] == "failed"
        children = [entry for entry in _CAPTURED_ADDS if getattr(entry, "workflow_id", None) == _CHILD_WF_ID]
        assert len(children) == _MAX_SUB_WORKFLOW_DEPTH
        children_by_depth = {entry.execution_metadata["sub_workflow_depth"]: entry for entry in children}
        assert set(children_by_depth) == set(range(1, _MAX_SUB_WORKFLOW_DEPTH + 1))
        for depth, child in children_by_depth.items():
            expected_parent_id = _PARENT_EXECUTION_ID if depth == 1 else children_by_depth[depth - 1].id
            assert child.execution_metadata["parent_execution_id"] == str(expected_parent_id)


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowSiblingInvocations:
    """Prove siblings are independent calls and do not consume one another's depth budget."""

    @pytest.mark.parametrize(
        ("invocation_pattern", "child_pattern"),
        [("parallel", "different"), ("parallel", "same"), ("sequential", "same")],
        ids=["parallel-different-children", "parallel-same-child", "sequential-same-child"],
    )
    async def test_sibling_calls_keep_independent_identity_input_and_depth(
        self,
        temporal_env: object,
        invocation_pattern: str,
        child_pattern: str,
    ) -> None:
        _CAPTURED_ADDS.clear()
        sequential = invocation_pattern == "sequential"
        same_child = child_pattern == "same"
        first_child_id = str(_CHILD_WF_ID)
        second_child_id = first_child_id if same_child else str(uuid4())
        child_ids = {"call_alpha": first_child_id, "call_beta": second_child_id}
        child_records = {
            first_child_id: _child_workflow_record(first_child_id, "child-alpha", _CHILD_WORKFLOW_DEF),
        }
        if not same_child:
            child_records[second_child_id] = _child_workflow_record(
                second_child_id,
                "child-beta",
                _CHILD_WORKFLOW_DEF,
            )
        metadata = _parent_workflow_metadata()
        metadata["sub_workflow_depth"] = _MAX_SUB_WORKFLOW_DEPTH - 1

        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_parent_workflow_def_with_sibling_children(child_ids, sequential=sequential),
            workflow_name="sub-wf-sibling-boundary",
            workflow_metadata=metadata,
            child_records=child_records,
        )

        assert result["status"] == "completed", result["failed_activities"]
        assert {"call_alpha", "call_beta"}.issubset(result["completed_activities"])
        outputs = {node_id: result["activity_outputs"][node_id] for node_id in child_ids}
        assert outputs["call_alpha"]["child_workflow_id"] == first_child_id
        assert outputs["call_beta"]["child_workflow_id"] == second_child_id
        child_execution_ids = {output["child_execution_id"] for output in outputs.values()}
        assert len(child_execution_ids) == 2
        assert all(output["child_status"] == "completed" for output in outputs.values())
        if not sequential:
            assert {"join_children", "after_children"}.issubset(result["completed_activities"])

        children = [
            entry for entry in _CAPTURED_ADDS if str(getattr(entry, "workflow_id", "")) in set(child_ids.values())
        ]
        assert len(children) == 2
        children_by_node = {entry.execution_metadata["parent_node_id"]: entry for entry in children}
        assert set(children_by_node) == {"call_alpha", "call_beta"}
        assert children_by_node["call_alpha"].input_data == {"marker": "alpha"}
        assert children_by_node["call_beta"].input_data == {"marker": "beta"}
        assert all(
            entry.execution_metadata["sub_workflow_depth"] == _MAX_SUB_WORKFLOW_DEPTH
            for entry in children_by_node.values()
        )

    async def test_parallel_child_failure_does_not_cancel_its_sibling(self, temporal_env: object) -> None:
        _CAPTURED_ADDS.clear()
        failed_child_id, successful_child_id = str(uuid4()), str(uuid4())
        child_ids = {"call_alpha": failed_child_id, "call_beta": successful_child_id}
        workflow_definition = _parent_workflow_def_with_sibling_children(child_ids, sequential=False)
        workflow_definition["nodes"][0]["settings"] = {"continue_on_failure": True}
        child_records = {
            failed_child_id: _child_workflow_record(failed_child_id, "failing-child", _FAILING_CHILD_WORKFLOW_DEF),
            successful_child_id: _child_workflow_record(
                successful_child_id,
                "successful-child",
                _CHILD_WORKFLOW_DEF,
            ),
        }

        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=workflow_definition,
            workflow_name="sub-wf-parallel-child-failure-isolation",
            child_records=child_records,
        )

        assert result["status"] == "completed_with_errors"
        assert "call_alpha" in result["failed_activities"]
        assert "call_beta" in result["completed_activities"]
        assert result["activity_outputs"]["call_alpha"]["child_status"] == "failed"
        assert result["activity_outputs"]["call_beta"]["child_status"] == "completed"
        assert {"join_children", "after_children"}.issubset(result["completed_activities"])
        child_executions = [
            entry
            for entry in _CAPTURED_ADDS
            if str(getattr(entry, "workflow_id", "")) in {failed_child_id, successful_child_id}
        ]
        assert len(child_executions) == 2

    @pytest.mark.usefixtures("_ep_cancellation_acknowledged")
    async def test_cancelling_one_parallel_child_leaves_its_running_sibling_intact(
        self,
        temporal_env: object,
        script_observer: _ScriptObserver,
    ) -> None:
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        alpha_started, alpha_release = script_observer.gate("echo hold-alpha")
        beta_started, beta_release = script_observer.gate("echo hold-beta")
        parent_execution_id = str(uuid4())
        child_alpha_id, child_beta_id = str(uuid4()), str(uuid4())
        child_ids = {"call_alpha": child_alpha_id, "call_beta": child_beta_id}
        parent_definition = _parent_workflow_def_with_sibling_children(child_ids, sequential=False)
        parent_definition["nodes"][0]["settings"] = {"continue_on_failure": True}
        child_records = {
            child_alpha_id: _child_workflow_record(
                child_alpha_id,
                "parallel-alpha",
                {
                    "name": "child",
                    "schema_version": "2.1.0",
                    "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
                    "nodes": [
                        {
                            "id": "hold_alpha",
                            "type": "script_bash",
                            "parameters": {"code": "echo hold-alpha"},
                        },
                    ],
                    "edges": [{"from": "child_trigger", "to": "hold_alpha"}],
                },
            ),
            child_beta_id: _child_workflow_record(
                child_beta_id,
                "parallel-beta",
                {
                    "name": "child",
                    "schema_version": "2.1.0",
                    "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
                    "nodes": [
                        {
                            "id": "hold_beta",
                            "type": "script_bash",
                            "parameters": {"code": "echo hold-beta"},
                        },
                    ],
                    "edges": [{"from": "child_trigger", "to": "hold_beta"}],
                },
            ),
        }

        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=[
                *_build_activities_for_children(
                    child_records,
                ),
                _noop_cancel_approval_activity,
                _noop_cancel_agentic_activity,
            ],
        ):
            service = TemporalExecutionService(temporal_client=temporal_env.client, task_queue=_TASK_QUEUE)
            start = await service.start_workflow(
                workflow_def=parent_definition,
                workflow_name="sub-wf-parallel-child-cancellation-isolation",
                trigger_node_id="trigger",
                include_node_results=True,
                execution_id=parent_execution_id,
                workflow_metadata=_parent_workflow_metadata(parent_execution_id),
            )
            parent_handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
            try:
                await asyncio.wait_for(
                    asyncio.gather(
                        alpha_started.wait(),
                        beta_started.wait(),
                    ),
                    timeout=10,
                )
                child_executions = [
                    entry
                    for entry in _CAPTURED_ADDS
                    if str(getattr(entry, "workflow_id", "")) in {child_alpha_id, child_beta_id}
                ]
                assert len(child_executions) == 2
                child_handles = {
                    str(entry.workflow_id): temporal_env.client.get_workflow_handle(entry.temporal_workflow_id)
                    for entry in child_executions
                }
                alpha_handle = child_handles[child_alpha_id]
                beta_handle = child_handles[child_beta_id]

                await alpha_handle.cancel()

                async def wait_for_alpha_cancellation() -> WorkflowExecutionDescription:
                    while True:
                        description = await alpha_handle.describe()
                        if description.status is not None and description.status.name in {"CANCELED", "CANCELLED"}:
                            return description
                        await asyncio.sleep(0.05)

                alpha_description = await asyncio.wait_for(wait_for_alpha_cancellation(), timeout=10)
                assert alpha_description.status is not None
                assert alpha_description.status.name in {"CANCELED", "CANCELLED"}
                beta_description = await beta_handle.describe()
                assert beta_description.status is not None
                assert beta_description.status.name == "RUNNING"

                beta_release.set()
                result: dict[str, Any] = await asyncio.wait_for(
                    parent_handle.result(),
                    timeout=_WORKFLOW_RESULT_TIMEOUT,
                )
            finally:
                alpha_release.set()
                beta_release.set()

        assert result["status"] == "completed_with_errors"
        assert result["activity_outputs"]["call_alpha"]["child_status"] == "cancelled"
        assert result["activity_outputs"]["call_beta"]["child_status"] == "completed"
        assert "call_beta" in result["completed_activities"]
        assert "call_alpha" in result["cancelled_activities"]
        assert {"join_children", "after_children"}.issubset(result["completed_activities"])


@pytest.mark.integration
@pytest.mark.asyncio
class TestNestedSubWorkflowComposition:
    """Exercise a valid multi-level chain through Temporal, including returned output propagation."""

    async def test_three_level_chain_preserves_lineage_inputs_and_outputs(self, temporal_env: object) -> None:
        _CAPTURED_ADDS.clear()
        workflow_a_id, workflow_b_id, workflow_c_id = (str(uuid4()) for _ in range(3))
        child_records = {
            workflow_a_id: _child_workflow_record(
                workflow_a_id,
                "nested-child-a",
                _composed_child_workflow_def(workflow_b_id),
            ),
            workflow_b_id: _child_workflow_record(
                workflow_b_id,
                "nested-child-b",
                _composed_child_workflow_def(workflow_c_id),
            ),
            workflow_c_id: _child_workflow_record(
                workflow_c_id,
                "nested-child-c",
                _composed_child_workflow_def(None),
            ),
        }

        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_nested_parent_workflow_def(workflow_a_id),
            workflow_name="sub-wf-three-level-chain",
            child_records=child_records,
        )

        assert result["status"] == "completed", result["failed_activities"]
        assert result["activity_outputs"]["call_a"]["child_status"] == "completed"
        assert result["activity_outputs"]["call_a"]["outputs"] == {"marker": "from-parent"}
        assert result["activity_outputs"]["consume_nested"]["stdout_json"] == {"marker": "from-parent"}

        child_executions = [
            entry
            for entry in _CAPTURED_ADDS
            if str(getattr(entry, "workflow_id", "")) in {workflow_a_id, workflow_b_id, workflow_c_id}
        ]
        assert len(child_executions) == 3
        children_by_workflow = {str(entry.workflow_id): entry for entry in child_executions}
        assert set(children_by_workflow) == {workflow_a_id, workflow_b_id, workflow_c_id}
        assert children_by_workflow[workflow_a_id].execution_metadata["parent_execution_id"] == _PARENT_EXECUTION_ID
        assert children_by_workflow[workflow_b_id].execution_metadata["parent_execution_id"] == str(
            children_by_workflow[workflow_a_id].id
        )
        assert children_by_workflow[workflow_c_id].execution_metadata["parent_execution_id"] == str(
            children_by_workflow[workflow_b_id].id
        )
        assert {entry.execution_metadata["sub_workflow_depth"] for entry in child_executions} == {1, 2, 3}
        assert all(entry.input_data == {"marker": "from-parent"} for entry in child_executions)

    @pytest.mark.parametrize(
        ("failure_policy", "expected_status"),
        [("stop", "failed"), ("continue", "completed_with_errors")],
    )
    async def test_deep_child_failure_obeys_parent_continue_on_failure(
        self,
        temporal_env: object,
        failure_policy: str,
        expected_status: str,
    ) -> None:
        _CAPTURED_ADDS.clear()
        workflow_a_id, workflow_b_id, workflow_c_id = (str(uuid4()) for _ in range(3))
        child_records = {
            workflow_a_id: _child_workflow_record(
                workflow_a_id,
                "nested-failure-child-a",
                _composed_child_workflow_def(workflow_b_id),
            ),
            workflow_b_id: _child_workflow_record(
                workflow_b_id,
                "nested-failure-child-b",
                _composed_child_workflow_def(workflow_c_id),
            ),
            workflow_c_id: _child_workflow_record(
                workflow_c_id,
                "nested-failure-child-c",
                _composed_child_workflow_def(None, fail_leaf=True),
            ),
        }

        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_nested_parent_workflow_def(
                workflow_a_id,
                continue_on_failure=failure_policy == "continue",
                consume_output=False,
            ),
            workflow_name=f"sub-wf-three-level-failure-{failure_policy}",
            child_records=child_records,
        )

        assert result["status"] == expected_status
        # The cancelled grandchild fails B's invocation; A observes B's failed execution.
        assert result["activity_outputs"]["call_a"]["child_status"] == "failed"
        assert "call_a" in result["failed_activities"]
        assert ("consume_nested" in result["completed_activities"]) is (failure_policy == "continue")
        assert (
            len(
                [
                    entry
                    for entry in _CAPTURED_ADDS
                    if str(getattr(entry, "workflow_id", "")) in {workflow_a_id, workflow_b_id, workflow_c_id}
                ]
            )
            == 3
        )

    @pytest.mark.usefixtures("_ep_cancellation_acknowledged")
    async def test_parent_cancellation_reaches_an_in_flight_grandchild(
        self,
        temporal_env: object,
        script_observer: _ScriptObserver,
    ) -> None:
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        script_started, release_script = script_observer.gate(_HOLD_CHILD_SCRIPT)
        parent_execution_id = str(uuid4())
        workflow_a_id, workflow_b_id, workflow_c_id = (str(uuid4()) for _ in range(3))
        child_records = {
            workflow_a_id: _child_workflow_record(
                workflow_a_id,
                "nested-cancel-child-a",
                _composed_child_workflow_def(workflow_b_id),
            ),
            workflow_b_id: _child_workflow_record(
                workflow_b_id,
                "nested-cancel-child-b",
                _composed_child_workflow_def(workflow_c_id),
            ),
            workflow_c_id: _child_workflow_record(
                workflow_c_id,
                "nested-cancel-child-c",
                _composed_child_workflow_def(None, leaf_script_code=_HOLD_CHILD_SCRIPT),
            ),
        }

        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=[
                *_build_activities_for_children(
                    child_records,
                ),
                _noop_cancel_approval_activity,
                _noop_cancel_agentic_activity,
            ],
        ):
            service = TemporalExecutionService(temporal_client=temporal_env.client, task_queue=_TASK_QUEUE)
            start = await service.start_workflow(
                workflow_def=_nested_parent_workflow_def(workflow_a_id),
                workflow_name="sub-wf-nested-parent-cancellation",
                trigger_node_id="trigger",
                include_node_results=True,
                execution_id=parent_execution_id,
                workflow_metadata=_parent_workflow_metadata(parent_execution_id),
            )
            parent_handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
            try:
                await asyncio.wait_for(script_started.wait(), timeout=10)
                child_executions = [
                    entry
                    for entry in _CAPTURED_ADDS
                    if str(getattr(entry, "workflow_id", "")) in {workflow_a_id, workflow_b_id, workflow_c_id}
                ]
                assert len(child_executions) == 3
                child_handles = [
                    temporal_env.client.get_workflow_handle(entry.temporal_workflow_id) for entry in child_executions
                ]

                await parent_handle.cancel()
                with pytest.raises(WorkflowFailureError) as parent_failure:
                    await asyncio.wait_for(parent_handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
                assert isinstance(parent_failure.value.cause, TemporalCancelledError)

                async def child_statuses() -> list[str]:
                    statuses: list[str] = []
                    for child_handle in child_handles:
                        description = await child_handle.describe()
                        statuses.append(description.status.name if description.status is not None else "UNKNOWN")
                    return statuses

                async def wait_for_all_children_to_cancel() -> list[str]:
                    while True:
                        statuses = await child_statuses()
                        if all(status in {"CANCELED", "CANCELLED"} for status in statuses):
                            return statuses
                        await asyncio.sleep(0.05)

                statuses = await asyncio.wait_for(wait_for_all_children_to_cancel(), timeout=10)
                assert all(status in {"CANCELED", "CANCELLED"} for status in statuses)
            finally:
                release_script.set()

    @pytest.mark.parametrize(
        ("failure_policy", "expected_status"),
        [("stop", "failed"), ("continue", "completed_with_errors")],
    )
    @pytest.mark.usefixtures("_ep_cancellation_acknowledged")
    async def test_grandchild_cancellation_preserves_nested_step_and_parent_continuation_semantics(
        self,
        temporal_env: object,
        failure_policy: str,
        expected_status: str,
        script_observer: _ScriptObserver,
    ) -> None:
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        script_started, release_script = script_observer.gate(_HOLD_CHILD_SCRIPT)
        parent_execution_id = str(uuid4())
        workflow_a_id, workflow_b_id, workflow_c_id = (str(uuid4()) for _ in range(3))
        child_records = {
            workflow_a_id: _child_workflow_record(
                workflow_a_id,
                "nested-child-cancel-a",
                _composed_child_workflow_def(workflow_b_id),
            ),
            workflow_b_id: _child_workflow_record(
                workflow_b_id,
                "nested-child-cancel-b",
                _composed_child_workflow_def(workflow_c_id),
            ),
            workflow_c_id: _child_workflow_record(
                workflow_c_id,
                "nested-child-cancel-c",
                _composed_child_workflow_def(None, leaf_script_code=_HOLD_CHILD_SCRIPT),
            ),
        }

        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=[
                *_build_activities_for_children(
                    child_records,
                ),
                _noop_cancel_approval_activity,
                _noop_cancel_agentic_activity,
            ],
        ):
            service = TemporalExecutionService(temporal_client=temporal_env.client, task_queue=_TASK_QUEUE)
            start = await service.start_workflow(
                workflow_def=_nested_parent_workflow_def(
                    workflow_a_id,
                    continue_on_failure=failure_policy == "continue",
                    consume_output=False,
                ),
                workflow_name=f"sub-wf-grandchild-cancelled-{failure_policy}",
                trigger_node_id="trigger",
                include_node_results=True,
                execution_id=parent_execution_id,
                workflow_metadata=_parent_workflow_metadata(parent_execution_id),
            )
            parent_handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
            try:
                await asyncio.wait_for(script_started.wait(), timeout=10)
                child_executions = [
                    entry
                    for entry in _CAPTURED_ADDS
                    if str(getattr(entry, "workflow_id", "")) in {workflow_a_id, workflow_b_id, workflow_c_id}
                ]
                assert len(child_executions) == 3
                children_by_workflow = {str(entry.workflow_id): entry for entry in child_executions}
                grandchild = children_by_workflow[workflow_c_id]
                grandchild_handle = temporal_env.client.get_workflow_handle(grandchild.temporal_workflow_id)
                await grandchild_handle.cancel()
                result: dict[str, Any] = await asyncio.wait_for(
                    parent_handle.result(),
                    timeout=_WORKFLOW_RESULT_TIMEOUT,
                )
                middle_handle = temporal_env.client.get_workflow_handle(
                    children_by_workflow[workflow_b_id].temporal_workflow_id
                )
                middle_result: dict[str, Any] = await asyncio.wait_for(
                    middle_handle.result(),
                    timeout=_WORKFLOW_RESULT_TIMEOUT,
                )
                grandchild_description = await grandchild_handle.describe()
            finally:
                release_script.set()

        assert result["status"] == expected_status
        assert result["activity_outputs"]["call_a"]["child_status"] == "failed"
        assert "call_a" in result["failed_activities"]
        assert ("consume_nested" in result["completed_activities"]) is (failure_policy == "continue")
        assert middle_result["status"] == "failed"
        assert grandchild_description.status is not None
        assert grandchild_description.status.name in {"CANCELED", "CANCELLED"}

    async def test_grandchild_authorization_is_checked_before_its_execution_is_created(
        self,
    ) -> None:
        from syntara.authz.engine import clear_authz_cache

        _CAPTURED_ADDS.clear()
        workflow_a_id, workflow_b_id, workflow_c_id = (str(uuid4()) for _ in range(3))
        child_records = {
            workflow_a_id: _child_workflow_record(
                workflow_a_id,
                "nested-auth-child-a",
                _composed_child_workflow_def(workflow_b_id),
            ),
            workflow_b_id: _child_workflow_record(
                workflow_b_id,
                "nested-auth-child-b",
                _composed_child_workflow_def(workflow_c_id),
            ),
            workflow_c_id: _child_workflow_record(
                workflow_c_id,
                "nested-auth-child-c",
                _composed_child_workflow_def(None),
            ),
        }
        evaluator = _DenyThirdInvocationEvaluator()
        workflows = {workflow_id: records[0] for workflow_id, records in child_records.items()}
        versions = {str(records[1].id): records[1] for records in child_records.values()}

        @contextlib.asynccontextmanager
        async def factory() -> AsyncIterator[_MockSession]:
            yield _ChildMapSession(workflows, versions)

        setup = SubWorkflowSetupActivity(
            session_factory=factory,  # type: ignore[arg-type]
            task_queue=_TASK_QUEUE,
            evaluator=evaluator,
        )
        # The production authorization request is project-scoped and can be
        # cached across siblings. Clear between setup calls so this test proves
        # each nested boundary invokes the authorization path itself.
        clear_authz_cache()
        first = await setup.run(
            parameters={
                "workflow_id": workflow_a_id,
                "trigger_node_id": "child_trigger",
                "input_mapping": {"marker": "from-parent"},
            },
            parent_execution_id=_PARENT_EXECUTION_ID,
            parent_node_id="call_a",
            created_by_user_id=_PARENT_USER_ID,
            current_depth=0,
        )
        assert evaluator.invocation_count == 1
        clear_authz_cache()
        second = await setup.run(
            parameters={
                "workflow_id": workflow_b_id,
                "trigger_node_id": "child_trigger",
                "input_mapping": {"marker": "from-parent"},
            },
            parent_execution_id=first["execution_id"],
            parent_node_id="call_child",
            created_by_user_id=_PARENT_USER_ID,
            current_depth=1,
        )
        assert evaluator.invocation_count == 2
        clear_authz_cache()
        with pytest.raises(ApplicationError, match="Not authorized to run child workflow") as exc_info:
            await setup.run(
                parameters={
                    "workflow_id": workflow_c_id,
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {"marker": "from-parent"},
                },
                parent_execution_id=second["execution_id"],
                parent_node_id="call_child",
                created_by_user_id=_PARENT_USER_ID,
                current_depth=2,
            )

        assert exc_info.value.type == "SubWorkflowAuthorizationError"
        assert evaluator.invocation_count == 3
        child_executions = [
            entry
            for entry in _CAPTURED_ADDS
            if str(getattr(entry, "workflow_id", "")) in {workflow_a_id, workflow_b_id, workflow_c_id}
        ]
        assert len(child_executions) == 2
        assert {str(entry.workflow_id) for entry in child_executions} == {workflow_a_id, workflow_b_id}

    async def test_grandchild_project_boundary_is_checked_before_its_execution_is_created(
        self,
        temporal_env: object,
    ) -> None:
        _CAPTURED_ADDS.clear()
        workflow_a_id, workflow_b_id, workflow_c_id = (str(uuid4()) for _ in range(3))
        child_records = {
            workflow_a_id: _child_workflow_record(
                workflow_a_id,
                "nested-project-child-a",
                _composed_child_workflow_def(workflow_b_id),
            ),
            workflow_b_id: _child_workflow_record(
                workflow_b_id,
                "nested-project-child-b",
                _composed_child_workflow_def(workflow_c_id),
            ),
            workflow_c_id: _child_workflow_record(
                workflow_c_id,
                "nested-project-child-c",
                _composed_child_workflow_def(None),
                project_id=uuid4(),
            ),
        }

        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=_nested_parent_workflow_def(workflow_a_id),
            workflow_name="sub-wf-grandchild-project-denied",
            child_records=child_records,
        )

        assert result["status"] == "failed"
        assert "call_a" in result["failed_activities"]
        child_executions = [
            entry
            for entry in _CAPTURED_ADDS
            if str(getattr(entry, "workflow_id", "")) in {workflow_a_id, workflow_b_id, workflow_c_id}
        ]
        assert len(child_executions) == 2
        assert {str(entry.workflow_id) for entry in child_executions} == {workflow_a_id, workflow_b_id}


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

    async def test_retryable_child_activity_does_not_duplicate_child_execution(self, temporal_env: object) -> None:
        """A child HTTP activity can retry without retrying the parent Sub-workflow invocation."""
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CHILD_HTTP_RETRY_ATTEMPTS.clear()
        _CAPTURED_ADDS.clear()

        child_workflow_id = str(uuid4())
        child_workflow_def = {
            "name": "child",
            "schema_version": "2.0.0",
            "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "child_request",
                    "type": "http_request",
                    "parameters": {"method": "GET", "url": "https://example.test/retry"},
                    "settings": {
                        "retry_policy": {
                            "max_retries": 1,
                            "initial_interval": 1,
                            "max_interval": 1,
                            "backoff_coefficient": 1.0,
                        }
                    },
                }
            ],
            "edges": [{"from": "child_trigger", "to": "child_request"}],
        }
        child_records = {
            child_workflow_id: _child_workflow_record(child_workflow_id, "retry-child", child_workflow_def),
        }
        activities: list[Callable[..., Any]] = [
            *_build_activities_for_children(child_records),
            _retrying_child_http_activity,
        ]
        parent_execution_id = str(uuid4())
        parent_workflow_def = {
            "name": "parent",
            "schema_version": "2.0.0",
            "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "invoke_child",
                    "type": "sub_workflow",
                    "parameters": {
                        "workflow_id": child_workflow_id,
                        "trigger_node_id": "child_trigger",
                        "input_mapping": {},
                    },
                }
            ],
            "edges": [{"from": "trigger", "to": "invoke_child"}],
        }

        async with Worker(
            temporal_env.client,
            task_queue=_TASK_QUEUE,
            workflows=[OrchestratorWorkflow],
            activities=activities,
        ):
            start = await TemporalExecutionService(
                temporal_client=temporal_env.client,
                task_queue=_TASK_QUEUE,
            ).start_workflow(
                workflow_def=parent_workflow_def,
                workflow_name="sub-wf-child-activity-retry",
                trigger_node_id="trigger",
                include_node_results=True,
                execution_id=parent_execution_id,
                workflow_metadata=_parent_workflow_metadata(parent_execution_id),
            )
            parent_handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
            result: dict[str, Any] = await asyncio.wait_for(parent_handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
            parent_history = [event async for event in parent_handle.fetch_history_events()]

        child_execution_id = str(uuid5(_SUB_WORKFLOW_NAMESPACE, f"{parent_execution_id}:invoke_child"))
        child_executions = [
            entry
            for entry in _CAPTURED_ADDS
            if isinstance(getattr(entry, "execution_metadata", None), dict)
            and entry.execution_metadata.get("parent_execution_id") == parent_execution_id
        ]
        child_start_events = [
            event
            for event in parent_history
            if event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED
        ]

        assert result["status"] == "completed", result.get("failed_activities")
        assert len(_CHILD_HTTP_RETRY_ATTEMPTS) == 2
        assert len(child_executions) == 1
        assert str(child_executions[0].id) == child_execution_id
        assert child_executions[0].execution_metadata["parent_execution_id"] == parent_execution_id
        assert child_executions[0].execution_metadata["parent_node_id"] == "invoke_child"
        assert len(child_start_events) == 1


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowTimeouts:
    """Verify Sub-workflow execution timeout closes the child and fails its parent step."""

    async def test_node_timeout_closes_child_and_preserves_parent_failure_state(
        self,
        temporal_env: object,
    ) -> None:
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        child_workflow_def = {
            "name": "child",
            "schema_version": "2.1.0",
            "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "child_script",
                    "type": "script_bash",
                    "parameters": {"code": "sleep 30"},
                    "settings": {"timeout": 30},
                }
            ],
            "edges": [{"from": "child_trigger", "to": "child_script"}],
        }
        parent_definition = _parent_workflow_def_with_downstream()
        subworkflow_node = next(node for node in parent_definition["nodes"] if node["id"] == "sub_wf_node")
        subworkflow_node["settings"] = {"timeout": 2}

        result = await _run_parent_workflow(
            temporal_env,
            workflow_def=parent_definition,
            workflow_name="sub-wf-node-timeout-recovery",
            child_workflow_def=child_workflow_def,
        )

        expected_child_id = str(uuid5(_SUB_WORKFLOW_NAMESPACE, f"{_PARENT_EXECUTION_ID}:sub_wf_node"))
        child_record = next(
            record
            for record in _CAPTURED_ADDS
            if getattr(record, "execution_metadata", {}).get("parent_execution_id") == _PARENT_EXECUTION_ID
        )
        child_handle = temporal_env.client.get_workflow_handle(child_record.temporal_workflow_id)
        child_description = await child_handle.describe()
        child_close_events = [
            event
            async for event in child_handle.fetch_history_events()
            if event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT
        ]

        assert result["status"] == "failed"
        assert "Sub-workflow timed out" in result["failed_activities"]["sub_wf_node"]
        assert result["activity_outputs"]["sub_wf_node"]["child_execution_id"] == expected_child_id
        assert result["activity_outputs"]["sub_wf_node"]["child_status"] == "failed"
        assert "downstream_script" not in result["completed_activities"]
        assert child_description.status is not None
        assert child_description.status.name == "TIMED_OUT"
        assert len(child_close_events) == 1


def _foreach_parent_def() -> dict[str, Any]:
    """Parent: manual trigger -> for_each over two items -> sub_workflow body -> complete."""
    return {
        "name": "parent",
        "schema_version": "2.1.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {"id": "loop_node", "type": "loop", "parameters": {"type": "for_each", "items": '["a", "b"]'}},
            {
                "id": "sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {},
                },
            },
            {"id": "after_loop", "type": "script_bash", "parameters": {"code": "echo done"}},
        ],
        "edges": [
            {"from": "trigger", "to": "loop_node"},
            {"from": "loop_node", "to": "sub_wf_node", "from_port": "iterate"},
            {"from": "loop_node", "to": "after_loop", "from_port": "complete"},
        ],
    }


def _nested_foreach_parent_def() -> dict[str, Any]:
    """Build a parent with a Sub-workflow step inside nested for_each loops."""
    return {
        "name": "parent",
        "schema_version": "2.1.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {"id": "outer_loop", "type": "loop", "parameters": {"type": "for_each", "items": '["outer-a", "outer-b"]'}},
            {"id": "inner_loop", "type": "loop", "parameters": {"type": "for_each", "items": '["inner-x", "inner-y"]'}},
            {
                "id": "sub_wf_node",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(_CHILD_WF_ID),
                    "trigger_node_id": "child_trigger",
                    "input_mapping": {"marker": "${loop.item}"},
                },
            },
            {"id": "after_nested_loops", "type": "script_bash", "parameters": {"code": "echo done"}},
        ],
        "edges": [
            {"from": "trigger", "to": "outer_loop"},
            {"from": "outer_loop", "to": "inner_loop", "from_port": "iterate"},
            {"from": "inner_loop", "to": "sub_wf_node", "from_port": "iterate"},
            {"from": "outer_loop", "to": "after_nested_loops", "from_port": "complete"},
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
            if isinstance(obj, Execution):
                self._pending_execs.append(obj)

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
        metadata = _parent_workflow_metadata()
        metadata["sub_workflow_depth"] = _MAX_SUB_WORKFLOW_DEPTH - 1
        setup = SubWorkflowSetupActivity(
            session_factory=_recording_session_factory(created),  # type: ignore[arg-type]
            task_queue=_TASK_QUEUE,
        )
        activities: list[Callable[..., Any]] = [
            manual_trigger,
            subworkflow_trigger,
            execute_python_script_activity,
            execute_bash_script_activity,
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
                workflow_metadata=metadata,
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
        assert all(e.execution_metadata["sub_workflow_depth"] == _MAX_SUB_WORKFLOW_DEPTH for e in child_execs)

        # The child ids are iteration-aware, not the single non-loop derivation.
        non_loop_id = uuid5(_SUB_WORKFLOW_NAMESPACE, f"{_PARENT_EXECUTION_ID}:sub_wf_node")
        assert non_loop_id not in child_ids

        # Lineage metadata keeps the canvas node id, not the iteration-aware identity.
        for execution in child_execs:
            assert execution.execution_metadata["parent_node_id"] == "sub_wf_node"

    async def test_nested_for_each_subworkflow_calls_keep_full_iteration_identity_and_inputs(
        self,
        temporal_env: object,
    ) -> None:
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
            execute_python_script_activity,
            execute_bash_script_activity,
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
                workflow_def=_nested_foreach_parent_def(),
                workflow_name="sub-wf-nested-foreach",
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

        assert result["status"] == "completed", result["failed_activities"]
        assert "after_nested_loops" in result["completed_activities"]
        assert len(setup_activity_ids) == 4
        child_execs = [entry for entry in created if getattr(entry, "execution_metadata", None) is not None]
        assert len(child_execs) == 4

        expected_inputs_by_execution_id = {
            str(
                uuid5(
                    _SUB_WORKFLOW_NAMESPACE,
                    f"{_PARENT_EXECUTION_ID}:sub_wf_node_iter_{outer_index}_iter_{inner_index}",
                )
            ): item
            for outer_index in range(2)
            for inner_index, item in enumerate(("inner-x", "inner-y"))
        }
        actual_inputs_by_execution_id = {str(entry.id): entry.input_data["marker"] for entry in child_execs}
        assert actual_inputs_by_execution_id == expected_inputs_by_execution_id
        assert all(entry.execution_metadata["parent_node_id"] == "sub_wf_node" for entry in child_execs)


@pytest.mark.integration
@pytest.mark.asyncio
class TestSubWorkflowWorkerRestart:
    """Verify Temporal replays an open parent/child chain on a replacement worker."""

    async def test_replacement_worker_replays_child_while_parent_waits(
        self,
        temporal_env: object,
        script_observer: _ScriptObserver,
    ) -> None:
        from temporalio.testing import WorkflowEnvironment

        assert isinstance(temporal_env, WorkflowEnvironment)
        _CAPTURED_ADDS.clear()
        parent_execution_id = str(uuid4())
        child_execution_id = uuid5(_SUB_WORKFLOW_NAMESPACE, f"{parent_execution_id}:sub_wf_node")
        child_definition = {
            "name": "child",
            "schema_version": "2.1.0",
            "triggers": [{"id": "child_trigger", "type": "subworkflow_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "child_business_step",
                    "type": "script_bash",
                    "parameters": {"code": "echo child-business-operation"},
                },
                {
                    "id": "child_hold",
                    "type": "wait",
                    "parameters": {"duration": _WORKER_REPLAY_WAIT_SECONDS},
                },
            ],
            "edges": [
                {"from": "child_trigger", "to": "child_business_step"},
                {"from": "child_business_step", "to": "child_hold"},
            ],
        }
        child_records = {
            str(_CHILD_WF_ID): _child_workflow_record(
                str(_CHILD_WF_ID),
                "worker-replay-child",
                child_definition,
            ),
        }
        activities: list[Callable[..., Any]] = [
            *_build_activities_for_children(child_records),
            _worker_replay_wait_activity,
            complete_wait,
        ]
        sync_service = MagicMock()
        sync_service.temporal_client = temporal_env.client
        previous_sync_service = get_activity_sync_service()
        set_activity_sync_service(sync_service)
        try:
            with temporal_env.auto_time_skipping_disabled():
                async with Worker(
                    temporal_env.client,
                    task_queue=_TASK_QUEUE,
                    workflows=[OrchestratorWorkflow],
                    activities=activities,
                    max_cached_workflows=0,
                ):
                    start = await TemporalExecutionService(
                        temporal_client=temporal_env.client,
                        task_queue=_TASK_QUEUE,
                    ).start_workflow(
                        workflow_def=_parent_workflow_def(),
                        workflow_name=f"sub-wf-worker-restart-{uuid4().hex[:8]}",
                        trigger_node_id="trigger",
                        include_node_results=True,
                        execution_id=parent_execution_id,
                        workflow_metadata=_parent_workflow_metadata(parent_execution_id),
                    )
                    parent_handle = temporal_env.client.get_workflow_handle(start.temporal_workflow_id)
                    child_handle = temporal_env.client.get_workflow_handle(f"worker-replay-child-{child_execution_id}")
                    await _wait_for_temporal_event(child_handle, EventType.EVENT_TYPE_TIMER_STARTED)

            async with Worker(
                temporal_env.client,
                task_queue=_TASK_QUEUE,
                workflows=[OrchestratorWorkflow],
                activities=activities,
                max_cached_workflows=0,
            ):
                parent_completed_nodes = await parent_handle.query(
                    "get_completed_nodes",
                    rpc_timeout=timedelta(seconds=30),
                )
                child_completed_nodes = await child_handle.query(
                    "get_completed_nodes",
                    rpc_timeout=timedelta(seconds=30),
                )
                assert "sub_wf_node" not in parent_completed_nodes
                assert "child_business_step" in child_completed_nodes
                assert "child_hold" not in child_completed_nodes
                assert script_observer.submissions == ["echo child-business-operation"]

                await parent_handle.cancel()
                with pytest.raises(WorkflowFailureError) as parent_failure:
                    await asyncio.wait_for(parent_handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
                assert isinstance(parent_failure.value.cause, TemporalCancelledError)
                with pytest.raises(WorkflowFailureError):
                    await asyncio.wait_for(child_handle.result(), timeout=_WORKFLOW_RESULT_TIMEOUT)
        finally:
            set_activity_sync_service(previous_sync_service)


async def test_setup_activity_persists_child_execution_with_a_real_session(
    test_db_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Create a child execution through SubWorkflowSetupActivity on the real session.

    Every other test in this module hands the activity a ``_MockSession`` whose
    ``commit`` mirrors the child Execution into the database through the EP bridge
    (``_bridge_persist_execution``), so production's own ``session.add`` + ``commit``
    and the workflow->version->execution FK ordering are never exercised; a
    regression in that path would go unnoticed. This test wires the activity to the
    real ``test_db_session_factory`` and asserts the child Execution row is written
    by production code, covering the commit/FK-ordering path the bridged suite cannot.
    """
    actor_id = UUID(_PARENT_USER_ID)
    child_workflow_id = uuid4()
    child_version_id = uuid4()
    parent_workflow_id = uuid4()
    parent_version_id = uuid4()
    parent_execution_id = str(uuid4())
    parent_node_id = "sub_workflow_node"

    async with test_db_session_factory() as session:
        # Reuse the baseline project/users the autouse bridge fixture already seeded.
        await _bridge_ensure_user(session, actor_id)
        await _bridge_ensure_user(session, _CHILD_CREATED_BY)
        await _bridge_ensure_project(session, _CHILD_PROJECT_ID)

        # Publish the child: create it disabled, add its version, then enable it, so
        # the circular workflow<->version FK and the
        # ``(published_version_id IS NULL) = (NOT is_enabled)`` check both hold.
        child_workflow = Workflow(
            id=child_workflow_id,
            name="real-session-child",
            created_by=_CHILD_CREATED_BY,
            project_id=_CHILD_PROJECT_ID,
            is_enabled=False,
        )
        session.add(child_workflow)
        await session.flush()
        session.add(
            WorkflowVersion(
                id=child_version_id,
                workflow_id=child_workflow_id,
                version=1,
                schema_version="2.1.0",
                workflow_definition=_CHILD_WORKFLOW_DEF,
                created_by=_CHILD_CREATED_BY,
            )
        )
        await session.flush()
        child_workflow.published_version_id = child_version_id
        child_workflow.is_enabled = True
        session.add(child_workflow)
        await session.flush()

        # A parent execution in the SAME project, so the project-scope gate passes.
        parent_workflow = Workflow(
            id=parent_workflow_id,
            name="real-session-parent",
            created_by=actor_id,
            project_id=_CHILD_PROJECT_ID,
            is_enabled=False,
        )
        session.add(parent_workflow)
        await session.flush()
        session.add(
            WorkflowVersion(
                id=parent_version_id,
                workflow_id=parent_workflow_id,
                version=1,
                schema_version="2.1.0",
                workflow_definition=_parent_workflow_def(),
                created_by=actor_id,
            )
        )
        await session.flush()
        session.add(
            Execution(
                id=UUID(parent_execution_id),
                workflow_id=parent_workflow_id,
                workflow_version_id=parent_version_id,
                project_id=_CHILD_PROJECT_ID,
                created_by=actor_id,
                updated_by=actor_id,
                status=ExecutionStatus.RUNNING,
                temporal_workflow_id=f"real-session-parent-{parent_execution_id}",
            )
        )
        await session.commit()

    # The derived child id must not exist before the activity runs: the seeding above
    # creates the child workflow/version and the parent execution, never the child
    # Execution. Production's idempotency guard therefore takes the new-invocation path.
    expected_child_id = uuid5(_SUB_WORKFLOW_NAMESPACE, f"{parent_execution_id}:{parent_node_id}")
    async with test_db_session_factory() as session:
        assert await session.get(Execution, expected_child_id) is None, "child Execution must not pre-exist"

    # Production entry point on the REAL session factory (no _MockSession, no bridge).
    # evaluator=None skips the execute-permission check, as in the other tests.
    setup = SubWorkflowSetupActivity(
        session_factory=test_db_session_factory,
        task_queue=_TASK_QUEUE,
    )
    result = await setup.run(
        parameters={
            "workflow_id": str(child_workflow_id),
            "trigger_node_id": "child_trigger",
            "input_mapping": {"region": "west"},
        },
        parent_execution_id=parent_execution_id,
        parent_node_id=parent_node_id,
        created_by_user_id=_PARENT_USER_ID,
        current_depth=0,
    )

    assert result["execution_id"] == str(expected_child_id)

    # Re-open the DB and assert the row was persisted by production code itself.
    async with test_db_session_factory() as session:
        persisted = await session.get(Execution, expected_child_id)
    assert persisted is not None, "SubWorkflowSetupActivity did not persist the child Execution"
    assert persisted.workflow_id == child_workflow_id
    assert persisted.workflow_version_id == child_version_id
    assert persisted.project_id == _CHILD_PROJECT_ID
    assert persisted.status == ExecutionStatus.PENDING
    assert persisted.created_by == actor_id
    assert persisted.input_data == {"region": "west"}
    assert persisted.trigger_type == ActivityName.SUBWORKFLOW_TRIGGER.value
    metadata = persisted.execution_metadata
    assert metadata is not None
    assert metadata["parent_execution_id"] == parent_execution_id
    assert metadata["parent_node_id"] == parent_node_id
