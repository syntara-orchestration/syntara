"""Contract and completion behavior of the Execution Plane test double."""

import asyncio
from importlib.resources import files
from typing import Any
from uuid import UUID, uuid4

import pytest
import yaml
from execution_plane_client.commands.work import WorkExecute, WorkloadInvocation
from jsonschema import Draft202012Validator

from tests.fixtures.fake_execution_plane import FakeExecutionPlaneHttpClient, execute_fixture_script


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("language", "code", "stdout_json"),
    [
        ("bash", "echo step", None),
        ("bash", "echo '{\"value\": 1}'", None),
        ("python", "print('step')", None),
        ("python", "print('{\"value\": 1}')", {"value": 1}),
    ],
)
async def test_script_output_matches_plugin_contract(language: str, code: str, stdout_json: object) -> None:
    result, status = await execute_fixture_script(
        {"invocation": {"step_revision_id": f"syntara.script-{language}", "inputs": {"code": code}}}
    )
    manifest = yaml.safe_load(
        files("syntara.execution_plane.registry.manifests").joinpath(f"script-{language}.yaml").read_text()
    )
    assert status == "completed"
    Draft202012Validator(manifest["spec"]["output"]["value"]).validate(result["output"])
    if language == "python":
        assert result["output"]["stdout_json"] == stdout_json
    else:
        assert "stdout_json" not in result["output"]


@pytest.mark.asyncio
async def test_submission_schedules_callback_without_work_state() -> None:
    work_item_id = uuid4()
    release_callback = asyncio.Event()
    callback_finished = asyncio.Event()
    runtime_context: dict[str, object] = {
        "execution_id": str(uuid4()),
        "canvas_node_id": "node",
        "temporal_activity_id": "node",
    }
    completions: list[tuple[UUID, str, dict[str, Any], dict[str, Any]]] = []

    async def on_completion(
        item_id: UUID,
        item_status: str,
        item_result: dict[str, Any],
        item_context: dict[str, Any],
    ) -> None:
        await release_callback.wait()
        completions.append((item_id, "completed", {"output": {}}, item_context))
        callback_finished.set()

    client = FakeExecutionPlaneHttpClient(on_completion=on_completion)
    message = WorkExecute(
        work_item_id=work_item_id,
        runtime_context=runtime_context,
        invocation=WorkloadInvocation(
            step_revision_id="syntara.script-python.script-python",
            inputs={"code": "print('step')"},
            credential_bindings=[],
            timeout_seconds=1,
        ),
        image="quay.io/example/script-python:test",
        output_config=None,
    ).to_message(source_id=str(uuid4()), destination_id=str(uuid4()), client_id=str(uuid4()))

    receipt = await client.submit_command(message)

    assert receipt.resource is not None
    assert receipt.resource.resource_id == work_item_id
    assert not completions
    release_callback.set()
    await asyncio.wait_for(callback_finished.wait(), timeout=1)
    assert len(completions) == 1
    assert completions[0][0] == work_item_id
    assert completions[0][3] == runtime_context
