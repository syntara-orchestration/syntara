"""Live HTTP acceptance against a configured public httpbin-compatible fixture.

Require both AO and EP evidence; cover default-target and explicitly pinned EP placement.
The fixture endpoint must be owned by the test operator and allow delayed requests.
"""

from __future__ import annotations

import os
import time
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit
from uuid import UUID, uuid4, uuid5

import pytest

if TYPE_CHECKING:
    from collections.abc import Iterator

    from tests.e2e.execution_plane.conftest import AoClient, EpClient

pytestmark = pytest.mark.e2e
_NODE_ID = "http_acceptance"
_TERMINAL = {"completed", "failed", "cancelled", "completed_with_errors"}


@pytest.fixture(scope="session", autouse=True)
def http_fixture() -> tuple[str, str]:
    if os.environ.get("E2E_HTTP_REQUIRED") == "1":
        missing = [
            name for name in ("EP_API_URL", "E2E_HTTP_BASE_URL", "E2E_HTTP_TARGET_ID") if not os.environ.get(name)
        ]
        if missing:
            pytest.fail("Required HTTP acceptance configuration missing: " + ", ".join(missing))
    base = os.environ.get("E2E_HTTP_BASE_URL")
    target = os.environ.get("E2E_HTTP_TARGET_ID")
    if not base or not target:
        message = "Set E2E_HTTP_BASE_URL and E2E_HTTP_TARGET_ID for live HTTP EP acceptance"
        if os.environ.get("E2E_HTTP_REQUIRED") == "1":
            pytest.fail(message)
        pytest.skip(message)
    assert base.startswith("https://"), "Use an operator-owned public HTTPS httpbin-compatible endpoint"
    return base.rstrip("/"), str(UUID(target))


@pytest.fixture
def http_workflows(ao_client: AoClient) -> Iterator[list[tuple[str, str | None]]]:
    created: list[tuple[str, str | None]] = []
    try:
        yield created
    finally:
        for workflow_id, execution_id in reversed(created):
            if execution_id and ao_client.get_execution(execution_id).get("status") not in _TERMINAL:
                ao_client.cancel_execution(execution_id)
                _wait_terminal(ao_client, execution_id)
            ao_client.delete_workflow(workflow_id)


def _start(
    ao: AoClient,
    workflows: list[tuple[str, str | None]],
    fixture: tuple[str, str],
    path: str,
    *,
    pin_target: bool = False,
    timeout: int = 60,
    outputs: dict[str, str] | None = None,
    method: str = "GET",
    max_retries: int = 0,
    loop: bool = False,
    binding: str | None = None,
    second_request: tuple[str, str] | None = None,
) -> tuple[str, str]:
    base, target = fixture
    marker = uuid4().hex
    parameters: dict[str, Any] = {"method": method, "url": base + path, "query_params": {"marker": marker}}
    if pin_target:
        parameters["execution_profile"] = {"type": "execution_target", "execution_target_id": target}
    if binding is not None:
        parameters["credential_id"] = binding
    name = f"http-acceptance-{marker[:8]}"
    definition: dict[str, Any] = {
        "name": name,
        "schema_version": "2.0.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": _NODE_ID,
                "type": "http_request",
                "parameters": parameters,
                **({"outputs": outputs} if outputs is not None else {}),
                "settings": {"timeout": timeout, "retry_policy": {"max_retries": max_retries, "initial_interval": 1}},
            }
        ],
        "edges": [{"from": "trigger", "to": _NODE_ID}],
    }
    if second_request:
        second_url, second_target_id = second_request
        second_node = {
            **definition["nodes"][0],
            "id": "second_request",
            "parameters": {
                **parameters,
                "url": second_url,
                "execution_profile": {"type": "execution_target", "execution_target_id": second_target_id},
            },
        }
        definition["nodes"].append(second_node)
        definition["edges"].append({"from": _NODE_ID, "to": second_node["id"]})
    if loop:
        definition["nodes"].insert(
            0, {"id": "loop", "type": "loop", "parameters": {"type": "for_each", "items": '["alpha", "bravo"]'}}
        )
        definition["edges"] = [
            {"from": "trigger", "to": "loop"},
            {"from": "loop", "to": _NODE_ID, "from_port": "iterate"},
            {"from": _NODE_ID, "to": "loop", "to_port": "iterate"},
        ]
    workflow = ao.create_workflow(
        {"name": name, "project_id": ao.default_project_id(), "workflow_definition": definition}
    )
    workflow_id = str(workflow["id"])
    workflows.append((workflow_id, None))
    execution = ao.create_execution(workflow_id)
    execution_id = str(execution["id"])
    workflows[-1] = (workflow_id, execution_id)
    return execution_id, marker


def _wait_terminal(ao: AoClient, execution_id: str) -> dict[str, Any]:
    deadline = time.monotonic() + float(os.environ.get("E2E_POLL_TIMEOUT", "180"))
    while time.monotonic() < deadline:
        execution = ao.get_execution(execution_id)
        if execution.get("status") in _TERMINAL:
            return execution
        time.sleep(1)
    ao.cancel_execution(execution_id)
    pytest.fail(f"HTTP execution {execution_id} did not reach a terminal state")


def _work(ep: EpClient, execution_id: str, activity_id: str = _NODE_ID) -> dict[str, Any] | None:
    return ep.get_work_item(str(uuid5(UUID(execution_id), activity_id)))


def _wait_work(ep: EpClient, execution_id: str, statuses: set[str]) -> dict[str, Any]:
    deadline = time.monotonic() + float(os.environ.get("E2E_POLL_TIMEOUT", "180"))
    while time.monotonic() < deadline:
        item = _work(ep, execution_id)
        if item is not None and item.get("status") in statuses:
            return item
        time.sleep(1)
    pytest.fail(f"HTTP work for {execution_id} did not reach {sorted(statuses)}")


@pytest.mark.parametrize("pin_target", [False, True], ids=["default-target", "explicit-target"])
def test_http_success_proves_selected_executor(ao_client, ep_client, http_fixture, http_workflows, *, pin_target: bool):
    execution_id, marker = _start(ao_client, http_workflows, http_fixture, "/get", pin_target=pin_target)
    execution = _wait_terminal(ao_client, execution_id)
    assert execution["status"] == "completed", execution.get("error_details")
    activities = ao_client.list_activities(execution_id)
    activity = next(a for a in activities if (a.get("activity_name") or a.get("activity_id")) == _NODE_ID)
    output = activity["output_data"]
    output = output.get("output", output)
    assert output["status_code"] == 200
    assert output["body"]["args"]["marker"] == marker
    item = _wait_work(ep_client, execution_id, {"completed"})
    assert item["claimed_at"]
    assert item["completed_at"]
    assert item["runtime_context"]["execution_id"] == execution_id
    placed = ep_client.list_work_items(work_item_id=str(item["id"]), execution_target_id=http_fixture[1])
    expected_placement = "explicit target" if pin_target else "configured default target"
    assert [str(row["id"]) for row in placed] == [str(item["id"])], f"HTTP did not run on the {expected_placement}"
    assert item["result"]["output"]["body"]["args"]["marker"] == marker


@pytest.mark.parametrize(
    ("path", "timeout"), [("/status/503", 60), ("/delay/10", 2)], ids=["upstream-error", "timeout"]
)
def test_http_ep_failure_reaches_ao(ao_client, ep_client, http_fixture, http_workflows, path, timeout):
    execution_id, _ = _start(ao_client, http_workflows, http_fixture, path, timeout=timeout)
    execution = _wait_terminal(ao_client, execution_id)
    assert execution["status"] in {"failed", "completed_with_errors"}
    item = _wait_work(ep_client, execution_id, {"failed", "cancelled"})
    assert item["runtime_context"]["execution_id"] == execution_id
    assert item["claimed_at"], "Failure happened before an EP worker claimed the HTTP request"


def test_http_cancellation_reaches_ep(ao_client, ep_client, http_fixture, http_workflows):
    execution_id, _ = _start(ao_client, http_workflows, http_fixture, "/delay/30", timeout=120)
    _wait_work(ep_client, execution_id, {"running"})
    ao_client.cancel_execution(execution_id)
    assert _wait_terminal(ao_client, execution_id)["status"] == "cancelled"
    item = _wait_work(ep_client, execution_id, {"cancelled"})
    assert item["cancellation_requested"] is True


@pytest.mark.parametrize(
    "outputs",
    [{}, {"code": "${result.status_code}", "marker": "${result.body.args.marker}"}],
    ids=["suppress-output", "map-output"],
)
def test_http_ep_maps_output_after_validating_full_result(ao_client, ep_client, http_fixture, http_workflows, outputs):
    execution_id, marker = _start(ao_client, http_workflows, http_fixture, "/get", outputs=outputs)
    execution = _wait_terminal(ao_client, execution_id)
    assert execution["status"] == "completed", execution.get("error_details")
    activity = next(
        a
        for a in ao_client.list_activities(execution_id)
        if (a.get("activity_name") or a.get("activity_id")) == _NODE_ID
    )
    output = activity["output_data"]
    output = output.get("output", output)
    assert output == ({"code": 200, "marker": marker} if outputs else {})
    # EP must retain the full Action contract, independently of the AO projection.
    item = _wait_work(ep_client, execution_id, {"completed"})
    assert item["claimed_at"]
    assert item["result"]["output"]["status_code"] == 200
    assert item["result"]["output"]["body"]["args"]["marker"] == marker


@pytest.mark.parametrize(("method", "attempts"), [("GET", 3), ("POST", 1)])
def test_http_ep_retries_only_safe_transient_requests(
    ao_client, ep_client, http_fixture, http_workflows, method, attempts
):
    execution_id, _ = _start(ao_client, http_workflows, http_fixture, "/status/503", method=method, max_retries=2)
    assert _wait_terminal(ao_client, execution_id)["status"] in {"failed", "completed_with_errors"}
    for attempt in range(1, attempts + 1):
        activity_id = _NODE_ID if attempt == 1 else f"__internal__http_retry_{attempt}::{_NODE_ID}"
        item = _work(ep_client, execution_id, activity_id)
        assert item is not None, f"Missing work for HTTP attempt {attempt}"
        assert item["status"] == "failed"
        assert item["claimed_at"]
        assert item["runtime_context"]["temporal_activity_id"] == activity_id
        assert item["runtime_context"]["canvas_node_id"] == _NODE_ID
    assert _work(ep_client, execution_id, f"__internal__http_retry_{attempts + 1}::{_NODE_ID}") is None


def test_http_ep_loop_correlates_each_occurrence(ao_client, ep_client, http_fixture, http_workflows):
    execution_id, marker = _start(ao_client, http_workflows, http_fixture, "/get", loop=True)
    execution = _wait_terminal(ao_client, execution_id)
    assert execution["status"] == "completed", execution.get("error_details")
    work_ids = set()
    for index in range(2):
        activity_id = f"http:{_NODE_ID}:{index}"
        item = _work(ep_client, execution_id, activity_id)
        assert item is not None, f"Missing loop occurrence {index}"
        assert item["status"] == "completed"
        assert item["claimed_at"]
        assert item["runtime_context"]["canvas_node_id"] == _NODE_ID
        assert item["runtime_context"]["temporal_activity_id"] == activity_id
        assert item["result"]["output"]["body"]["args"]["marker"] == marker
        work_ids.add(item["id"])
    assert len(work_ids) == 2
    assert _work(ep_client, execution_id) is None


@pytest.mark.parametrize("loop", [False, True], ids=["flat", "loop"])
def test_http_ep_bearer_callback_reaches_authorized_fixture(
    ao_client, ep_client, http_fixture, http_workflows, *, loop
):
    credential_id = os.environ.get("E2E_HTTP_CREDENTIAL_ID")
    if not credential_id:
        if os.environ.get("E2E_HTTP_REQUIRED") == "1":
            pytest.fail("Set E2E_HTTP_CREDENTIAL_ID for required bearer acceptance")
        pytest.skip("Set E2E_HTTP_CREDENTIAL_ID for live bearer acceptance")
    binding = str(UUID(credential_id))
    execution_id, marker = _start(ao_client, http_workflows, http_fixture, "/bearer-check", loop=loop, binding=binding)
    execution = _wait_terminal(ao_client, execution_id)
    assert execution["status"] == "completed", "Credentialed HTTP execution did not complete"
    activity_ids = [f"http:{_NODE_ID}:{i}" for i in range(2)] if loop else [_NODE_ID]
    for activity_id in activity_ids:
        item = _work(ep_client, execution_id, activity_id)
        assert item is not None
        assert item["status"] == "completed"
        assert item["claimed_at"]
        assert item["runtime_context"]["canvas_node_id"] == _NODE_ID
        body = item["result"]["output"]["body"]
        # The operator fixture verifies the token and must never echo it back.
        assert set(body) <= {"authenticated", "args"}
        assert body.get("authenticated") is True
        assert body.get("args", {}).get("marker") == marker


def test_http_project_credential_serves_two_origins(
    ao_client, http_author_client, ep_client, http_fixture, http_workflows
):
    second = os.environ.get("E2E_HTTP_SECOND_BASE_URL")
    credential = os.environ.get("E2E_HTTP_CREDENTIAL_ID")
    explicit_target = os.environ.get("E2E_HTTP_SECOND_TARGET_ID")
    if not second or not credential or not explicit_target:
        message = "Set E2E_HTTP_SECOND_BASE_URL, E2E_HTTP_CREDENTIAL_ID and E2E_HTTP_SECOND_TARGET_ID"
        if os.environ.get("E2E_HTTP_REQUIRED") == "1":
            pytest.fail(message)
        pytest.skip(message)
    assert urlsplit(second).scheme == "https"
    assert urlsplit(second).hostname != urlsplit(http_fixture[0]).hostname
    explicit_target = str(UUID(explicit_target))
    assert explicit_target != http_fixture[1], "Use a different target to verify explicit placement"
    project_id = http_author_client.default_project_id()
    starting_integrations = ao_client.project_integration_count(project_id)
    execution_id, marker = _start(
        http_author_client,
        http_workflows,
        http_fixture,
        "/bearer-check",
        binding=str(UUID(credential)),
        second_request=(second.rstrip("/") + "/bearer-check", explicit_target),
    )
    execution = _wait_terminal(http_author_client, execution_id)
    assert execution["status"] == "completed"
    item_ids = set()
    for node_id, target_id in ((_NODE_ID, http_fixture[1]), ("second_request", explicit_target)):
        item = _work(ep_client, execution_id, node_id)
        assert item is not None
        assert item["status"] == "completed"
        assert item["runtime_context"]["canvas_node_id"] == node_id
        item_ids.add(item["id"])
        placed = ep_client.list_work_items(work_item_id=str(item["id"]), execution_target_id=target_id)
        assert [str(row["id"]) for row in placed] == [str(item["id"])]
        body = item["result"]["output"]["body"]
        assert body.get("authenticated") is True
        assert body.get("args", {}).get("marker") == marker
    assert len(item_ids) == 2
    assert ao_client.project_integration_count(project_id) == starting_integrations
