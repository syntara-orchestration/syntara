"""Shared utility functions for Syntara E2E tests."""

from __future__ import annotations

import copy
import os
import time
import urllib.parse
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

import httpx
import pytest
from syntara_api_client.models import (
    ExecutionCreate,
    ExecutionRead,
    WorkflowCreate,
    WorkflowUpdate,
)
from syntara_api_client.models.approval_request_status import ApprovalRequestStatus
from syntara_api_client.models.execution_status import ExecutionStatus
from syntara_api_client.models.form_prompt_status import FormPromptStatus
from syntara_api_client.models.workflow_definition import WorkflowDefinition
from syntara_api_client.types import UnexpectedResponseException

if TYPE_CHECKING:
    from syntara_api_client.api import SyntaraApiRegistry
    from syntara_api_client.models.approval_request_read import ApprovalRequestRead
    from syntara_api_client.models.form_prompt_list_read import FormPromptListRead

POLL_INTERVAL = 1
POLL_TIMEOUT = 120
API_RETRIES = int(os.environ.get("E2E_API_RETRIES", "5"))
API_RETRY_DELAY = float(os.environ.get("E2E_API_RETRY_DELAY", "2"))

# Inline frozenset of terminal status strings — avoids importing from syntara app source.
TERMINAL_EXECUTION_STATUSES: frozenset[str] = frozenset({"completed", "completed_with_errors", "failed", "cancelled"})


def get_first_non_builtin_project_id(api: SyntaraApiRegistry) -> UUID:
    """Return the ID of the first available non-builtin project.

    Raises AssertionError if no non-builtin projects exist.
    """
    projects_list = api.projects.list().assert_and_get()
    for project in projects_list.resources:
        if not getattr(project, "is_builtin", False):
            return UUID(str(project.id))
    msg = "No non-builtin projects available"
    raise AssertionError(msg)


TERMINAL_STATUSES = {
    ExecutionStatus.COMPLETED,
    ExecutionStatus.COMPLETED_WITH_ERRORS,
    ExecutionStatus.FAILED,
    ExecutionStatus.CANCELLED,
}

# Activity-level terminal statuses as plain strings, mirroring ActivityStatus in the app.
# Inlined to avoid importing from syntara app source (see TERMINAL_EXECUTION_STATUSES above).
TERMINAL_ACTIVITY_STATUSES: frozenset[str] = frozenset({"completed", "failed", "skipped", "cancelled"})

# After an execution reaches a terminal state, its activity_execution rows may still be
# syncing from Temporal (e.g. an agentic node briefly reported as "running"). Wait up to
# this many seconds for every present activity to also reach a terminal state.
ACTIVITY_SETTLE_TIMEOUT = 15


def _retry_api_call(fn, *, retries: int = API_RETRIES, delay: float = API_RETRY_DELAY):  # noqa: ANN202
    """Retry an API call on transient failures (connection errors, server disconnects, 500s)."""
    last_exc = None
    for attempt in range(retries):
        try:
            result = fn()
        except httpx.TransportError as exc:
            last_exc = exc
            if attempt < retries - 1:
                time.sleep(delay)
                continue
            raise
        if hasattr(result, "status_code") and result.status_code >= 500 and attempt < retries - 1:
            time.sleep(delay)
            continue
        return result
    raise last_exc  # type: ignore[misc]


def _activities_settled(execution: ExecutionRead) -> bool:
    """True when every present activity has reached a terminal status.

    The execution-level status can flip to terminal a moment before the
    activity_execution rows finish syncing from Temporal, transiently leaving an
    activity (e.g. an agentic node) reported as "running". Absent activities
    (skipped branches with no row yet) are not waited on.
    """
    return all(getattr(a.status, "value", a.status) in TERMINAL_ACTIVITY_STATUSES for a in (execution.activities or []))


def _bounded_repr(value: object, limit: int = 500) -> str:
    """Return a bounded representation suitable for test failure messages."""
    rendered = repr(value)
    return rendered if len(rendered) <= limit else f"{rendered[:limit]}…"


def _activity_diagnostics(activity: object) -> dict[str, object]:
    """Build a compact activity snapshot for execution-timeout diagnostics."""
    output_data = getattr(activity, "output_data", None)
    if output_data is not None and hasattr(output_data, "to_dict"):
        output_data = output_data.to_dict()
    return {
        "activity_id": getattr(activity, "activity_id", None),
        "status": getattr(getattr(activity, "status", None), "value", getattr(activity, "status", None)),
        "output_data": output_data,
        "error_details": getattr(activity, "error_details", None),
    }


def _execution_diagnostics(execution: ExecutionRead) -> dict[str, object]:
    """Build the final execution state included in timeout failures."""
    return {
        "status": getattr(getattr(execution, "status", None), "value", getattr(execution, "status", None)),
        "error_details": getattr(execution, "error_details", None),
        "activities": [_activity_diagnostics(activity) for activity in (execution.activities or [])],
    }


def poll_execution(
    api: SyntaraApiRegistry, exec_id: str, timeout: int = POLL_TIMEOUT, interval: int = POLL_INTERVAL
) -> ExecutionRead:
    """Poll until execution reaches a terminal state, returning the final ExecutionRead.

    Once the execution is terminal, waits up to ``ACTIVITY_SETTLE_TIMEOUT`` additional
    seconds for every present activity row to also reach a terminal status, so callers
    don't observe an activity still marked "running" after the execution has completed.
    """
    elapsed = 0
    while elapsed < timeout:
        time.sleep(interval)
        elapsed += interval
        response = _retry_api_call(lambda: api.executions.get(execution_id=UUID(exec_id), include="activities"))
        execution: ExecutionRead = response.assert_and_get()
        if execution.status in TERMINAL_STATUSES:
            settle_elapsed = 0
            while not _activities_settled(execution) and settle_elapsed < ACTIVITY_SETTLE_TIMEOUT:
                time.sleep(interval)
                settle_elapsed += interval
                response = _retry_api_call(lambda: api.executions.get(execution_id=UUID(exec_id), include="activities"))
                execution = response.assert_and_get()
            return execution
    pytest.fail(
        f"Execution {exec_id} did not finish within {timeout}s. "
        f"Final state: {_bounded_repr(_execution_diagnostics(execution))}"
    )


def poll_for_pending_approval(
    api: SyntaraApiRegistry,
    execution_id: UUID,
    timeout: int = 30,
    interval: int = 1,
) -> ApprovalRequestRead:
    """Poll until a PENDING approval request appears for the given execution."""
    elapsed = 0
    while elapsed < timeout:
        time.sleep(interval)
        elapsed += interval
        response = _retry_api_call(
            lambda: api.approvals.list(
                execution_id=execution_id,
                status=ApprovalRequestStatus.PENDING,
                limit=5,
            )
        )
        result = response.assert_and_get()
        if result.resources:
            return cast("ApprovalRequestRead", result.resources[0])
    message = f"No PENDING approval for execution {execution_id} within {timeout}s."
    try:
        execution_response = _retry_api_call(
            lambda: api.executions.get(execution_id=execution_id, include="activities")
        )
        execution = execution_response.assert_and_get()
    except Exception:
        pytest.fail(f"{message} Check that Temporal is running: make temporal-run")
    pytest.fail(
        f"{message} "
        f"Execution state: {_bounded_repr(_execution_diagnostics(execution))}. "
        "If status is still running, ensure the Temporal worker is up and loaded this "
        "branch's code (restart `make dev` or use `make -C backend test-e2e` so "
        "e2e-run.sh starts a fresh stack)."
    )


def poll_for_pending_form_prompt(
    api: SyntaraApiRegistry,
    execution_id: UUID,
    timeout: int = 60,
    interval: int = 1,
) -> FormPromptListRead:
    """Poll until a PENDING form prompt appears for the given execution.

    FormPromptListRead carries no form_definition, so callers that need the
    resolved form must GET the prompt by id.
    """
    elapsed = 0
    while elapsed < timeout:
        time.sleep(interval)
        elapsed += interval
        response = _retry_api_call(
            lambda: api.form_prompts.list(
                execution_id=execution_id,
                status=FormPromptStatus.PENDING,
                limit=5,
            )
        )
        try:
            result = response.assert_and_get()
        except UnexpectedResponseException as exc:
            if exc.status_code == 502:
                pytest.skip("Backend returned 502 Bad Gateway - transient infrastructure issue")
            raise
        if result.resources:
            return cast("FormPromptListRead", result.resources[0])
    pytest.fail(
        f"No PENDING form prompt for execution {execution_id} within {timeout}s. "
        "Check that Temporal is running: make temporal-run"
    )


def wait_for_agentic_activity(
    api: SyntaraApiRegistry,
    execution_id: UUID,
    activity_id: str,
    *,
    max_polls: int = 30,
    poll_interval: int = 1,
) -> None:
    """Poll until the agentic activity is running and ready for a signal.

    Agentic nodes stay in ``running`` while blocked on the completion
    callback — they never reach ``waiting`` (that status is only for
    approval and wait nodes).  ``pending`` is too early: the Temporal
    workflow may not have started yet.
    """
    for _ in range(max_polls):
        exec_state = _retry_api_call(lambda: api.executions.get(execution_id=execution_id, include="activities"))
        execution: ExecutionRead = exec_state.assert_and_get()

        if execution.status in TERMINAL_STATUSES:
            pytest.fail(
                f"Execution reached terminal state '{execution.status}' before signal could be sent. "
                "The agent orchestrator may have completed the activity, or the activity failed."
            )

        activities_by_id = {a.activity_id: a for a in (execution.activities or [])}
        activity = activities_by_id.get(activity_id)
        if activity and activity.status in {"running", "waiting"}:
            return

        time.sleep(poll_interval)

    pytest.fail(f"Agentic activity '{activity_id}' did not reach running state within {max_polls * poll_interval}s")


def create_and_run_workflow(
    api: SyntaraApiRegistry,
    name: str,
    definition: dict[str, Any],
    timeout: int = POLL_TIMEOUT,
    project_id: UUID | None = None,
) -> ExecutionRead:
    """Create (or update) a workflow, execute it, and return the completed ExecutionRead.

    If *project_id* is not provided, the first available project is looked up from the API.
    """
    if project_id is None:
        project_id = get_first_non_builtin_project_id(api)

    list_response = _retry_api_call(
        lambda: api.workflows.list(additional_params={"name": name, "project_id[eq]": str(project_id)})
    )
    workflows_list = list_response.assert_and_get()
    existing = [w for w in workflows_list.resources if w.name == name]

    wf_def = WorkflowDefinition.from_dict(definition)

    if existing:
        wf_id = existing[0].id
        update_response = _retry_api_call(
            lambda: api.workflows.update(workflow_id=wf_id, body=WorkflowUpdate(workflow_definition=wf_def))
        )
        update_response.assert_and_get()
    else:
        create_response = _retry_api_call(
            lambda: api.workflows.create(
                body=WorkflowCreate(
                    name=name,
                    description=f"E2E test: {name}",
                    workflow_definition=wf_def,
                    project_id=project_id,
                )
            )
        )
        workflow = create_response.assert_and_get()
        wf_id = workflow.id

    trigger_node_id = definition.get("triggers", [{}])[0].get("id", "trigger")
    exec_response = _retry_api_call(
        lambda: api.executions.create(body=ExecutionCreate(workflow_id=wf_id, trigger_node_id=trigger_node_id))
    )
    execution = exec_response.assert_and_get()
    return poll_execution(api, str(execution.id), timeout=timeout)


# ---------------------------------------------------------------------------
# Reusable workflow definitions for verification / test-node tests
# ---------------------------------------------------------------------------

_TRIGGER: dict[str, Any] = {"id": "trigger", "type": "manual_trigger", "parameters": {}}

_CONDITION_NODE: dict[str, Any] = {
    "id": "condition_node",
    "name": "Check Condition",
    "type": "condition",
    "parameters": {"condition": "true"},
}

_ACTION_NODE: dict[str, Any] = {
    "id": "action_node",
    "name": "Run Action",
    "type": "script_bash",
    "parameters": {"code": "echo 'action executed'"},
}

_EXTRA_NODE: dict[str, Any] = {
    "id": "extra_node",
    "name": "Extra Step",
    "type": "script_bash",
    "parameters": {"code": "echo 'extra step'"},
}


def connected_definition() -> dict[str, Any]:
    """Trigger -> Condition -> Action (valid, fully connected)."""
    return copy.deepcopy(
        {
            "name": "verification-e2e",
            "schema_version": "2.1.0",
            "triggers": [_TRIGGER],
            "nodes": [_CONDITION_NODE, _ACTION_NODE],
            "edges": [
                {"from": "trigger", "to": "condition_node"},
                {"from": "condition_node", "to": "action_node", "from_port": "true"},
            ],
        }
    )


def orphaned_definition() -> dict[str, Any]:
    """Trigger -> Action only; Condition is orphaned (no incoming edge)."""
    return copy.deepcopy(
        {
            "name": "verification-e2e",
            "schema_version": "2.1.0",
            "triggers": [_TRIGGER],
            "nodes": [_CONDITION_NODE, _ACTION_NODE],
            "edges": [
                {"from": "trigger", "to": "action_node"},
            ],
        }
    )


def extended_definition() -> dict[str, Any]:
    """Trigger -> Condition -> Extra -> Action (valid, with extra node)."""
    return copy.deepcopy(
        {
            "name": "verification-e2e",
            "schema_version": "2.1.0",
            "triggers": [_TRIGGER],
            "nodes": [_CONDITION_NODE, _EXTRA_NODE, _ACTION_NODE],
            "edges": [
                {"from": "trigger", "to": "condition_node"},
                {"from": "condition_node", "to": "extra_node", "from_port": "true"},
                {"from": "extra_node", "to": "action_node"},
            ],
        }
    )


# ---------------------------------------------------------------------------
# Execution polling helper (from tests/e2e/conftest.py)
# ---------------------------------------------------------------------------


def poll_execution_until_complete(
    syntara_api: SyntaraApiRegistry,
    execution_id: UUID,
    max_polls: int = 30,
    poll_interval: int = 2,
) -> ExecutionRead:
    """Poll execution until it reaches a terminal state.

    Args:
        syntara_api: API client for making requests
        execution_id: ID of the execution to poll
        max_polls: Maximum number of polling attempts (default: 30)
        poll_interval: Seconds to wait between polls (default: 2)

    Returns:
        ExecutionRead with final terminal state (completed, failed, cancelled, or completed_with_errors)

    Once the execution is terminal, waits up to ``ACTIVITY_SETTLE_TIMEOUT`` additional
    seconds for every present activity row to also reach a terminal status, so callers
    don't observe an activity still marked "running" after the execution has completed
    (mirrors ``poll_execution``).

    Raises:
        AssertionError: If execution does not reach terminal state within timeout

    """
    for _ in range(max_polls):
        try:
            execution = syntara_api.executions.get(
                execution_id=execution_id,
                include="activities",
            ).assert_and_get()
        except UnexpectedResponseException as exc:
            # Transient gateway/server errors — treat as "not done yet" and keep polling
            if exc.status_code in (502, 503, 504):
                time.sleep(poll_interval)
                continue
            raise

        status = str(execution.status)
        if status in TERMINAL_EXECUTION_STATUSES:
            settle_elapsed = 0
            while not _activities_settled(execution) and settle_elapsed < ACTIVITY_SETTLE_TIMEOUT:
                time.sleep(poll_interval)
                settle_elapsed += poll_interval
                try:
                    execution = syntara_api.executions.get(
                        execution_id=execution_id,
                        include="activities",
                    ).assert_and_get()
                except UnexpectedResponseException as exc:
                    # Transient gateway/server errors — treat as "not settled yet" and keep polling
                    if exc.status_code in (502, 503, 504):
                        continue
                    raise
            return execution

        time.sleep(poll_interval)

    timeout_seconds = max_polls * poll_interval
    msg = (
        f"Execution {execution_id} did not complete within {timeout_seconds}s. "
        "Temporal may not be running. Start it with: make temporal-run"
    )
    raise AssertionError(msg)


# ---------------------------------------------------------------------------
# httpbin helpers — shared across E2E test files
# ---------------------------------------------------------------------------

# aap-dev deploys go-httpbin next to AO as Service ``httpbin`` on port 8080
# (see ansible/aap-dev commit 99b8902). The Temporal worker can reach that
# ClusterIP; it often cannot reach the public internet (httpbin.org).
#
# The in-cluster URL is HTTP because that Service has no TLS. That is an
# accepted trade-off for ephemeral Konflux/aap-dev CI: the cluster is torn
# down after the run, traffic stays on the overlay to a ClusterIP, and
# credentials sent to httpbin are synthetic E2E fixtures (never production
# secrets). Local and GitHub CI still use HTTPS. Do not reuse this URL
# outside E2E tests, and do not add TLS just for this fixture.
#
# ClusterIP targets are still SSRF-blocked unless ``httpbin`` is on
# ``spec.workflowHttpRequestAllowedHosts`` / ``APP_WORKFLOW_HTTP_REQUEST_ALLOWED_HOSTS``
# on the worker. aap-dev's AO CR already lists it; CI must not overwrite that
# allowlist to only ``myao-backend``.
_IN_CLUSTER_HTTPBIN_URL = "http://httpbin:8080"
_PUBLIC_HTTPBIN_URL = "https://httpbin.org"
# Exact hostnames only. Substring matching would accept evilhttpbin.com.
_HTTPBIN_ALLOWED_HOSTS = {"httpbin.org", "httpbin"}


def resolve_httpbin_url(
    configured: str | None = None,
    *,
    in_kubernetes: bool | None = None,
) -> str:
    """Return the httpbin base URL for E2E HTTP Request nodes.

    ``HTTPBIN_URL`` wins when its hostname is exactly one of
    ``_HTTPBIN_ALLOWED_HOSTS`` and the scheme is http or https. Otherwise
    prefer the in-cluster Service when running inside Kubernetes, and the
    public instance for local / GitHub CI.
    """
    if configured is None:
        configured = os.environ.get("HTTPBIN_URL")
    if configured:
        parsed = urllib.parse.urlparse(configured)
        if parsed.scheme in {"http", "https"} and parsed.hostname in _HTTPBIN_ALLOWED_HOSTS:
            return configured.rstrip("/")
    if in_kubernetes is None:
        in_kubernetes = bool(os.environ.get("KUBERNETES_SERVICE_HOST"))
    if in_kubernetes:
        return _IN_CLUSTER_HTTPBIN_URL
    return _PUBLIC_HTTPBIN_URL


HTTPBIN_URL: str = resolve_httpbin_url()
