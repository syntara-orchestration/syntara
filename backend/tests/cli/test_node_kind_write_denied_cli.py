"""CLI reporting of step-type write denials.

Each workflow write command runs end to end through the real Typer app, the
generated API client (request building and 403 response parsing) and the CLI
error path. Only the HTTP transport is replaced: it answers with the exact body
the backend's ``NODE_KIND_WRITE_DENIED`` handler produces.
"""

from __future__ import annotations

import json
from typing import Any
from unittest.mock import patch
from uuid import uuid4

import httpx
import pytest
from orchestrator_cli import app
from starlette.requests import Request
from typer.testing import CliRunner

from syntara.workflows.error_handlers import node_kind_write_denied_handler
from syntara.workflows.exceptions import NodeKindWriteDeniedError
from syntara.workflows.models.node_permission import BlockedStepType

WORKFLOW_ID = str(uuid4())
PROJECT_ID = str(uuid4())
DEFINITION = json.dumps(
    {
        "schema_version": "2.1.0",
        "triggers": [{"id": "trigger_manual", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "run",
                "name": "Run",
                "type": "script_bash",
                "parameters": {"code": "echo hello"},
            }
        ],
        "edges": [{"from": "trigger_manual", "to": "run"}],
    }
)

# (CLI arguments, expected HTTP method, expected path, backend operation wording)
COMMANDS: dict[str, tuple[list[str], str, str, str]] = {
    "create": (
        ["workflows", "create", "--name", "w", "--project-id", PROJECT_ID, "--workflow-definition", DEFINITION],
        "POST",
        "/api/v1/workflows",
        "create workflow",
    ),
    "import": (
        [
            "workflows",
            "create",
            "--name",
            "w",
            "--project-id",
            PROJECT_ID,
            "--workflow-definition",
            DEFINITION,
            "--is-import",
        ],
        "POST",
        "/api/v1/workflows",
        "import workflow",
    ),
    "save": (
        ["workflows", "update", WORKFLOW_ID, "--workflow-definition", DEFINITION],
        "PATCH",
        f"/api/v1/workflows/{WORKFLOW_ID}",
        "save workflow",
    ),
    "rename": (
        ["workflows", "update", WORKFLOW_ID, "--name", "renamed"],
        "PATCH",
        f"/api/v1/workflows/{WORKFLOW_ID}",
        "update workflow",
    ),
    "delete": (
        ["workflows", "delete", WORKFLOW_ID],
        "DELETE",
        f"/api/v1/workflows/{WORKFLOW_ID}",
        "delete workflow",
    ),
    "publish": (
        ["workflows", "publish-version", WORKFLOW_ID, "2"],
        "POST",
        f"/api/v1/workflows/{WORKFLOW_ID}/versions/2/publish",
        "publish workflow",
    ),
    "unpublish": (
        ["workflows", "unpublish", WORKFLOW_ID],
        "POST",
        f"/api/v1/workflows/{WORKFLOW_ID}/unpublish",
        "unpublish workflow",
    ),
    "restore": (
        ["workflows", "restore-version", WORKFLOW_ID, "1"],
        "POST",
        f"/api/v1/workflows/{WORKFLOW_ID}/versions/1/restore",
        "restore workflow",
    ),
    "version_metadata": (
        ["workflows", "update-version-metadata", WORKFLOW_ID, "1", "--name", "release"],
        "PATCH",
        f"/api/v1/workflows/{WORKFLOW_ID}/versions/1",
        "edit version metadata",
    ),
    "project_delete": (
        ["projects", "delete", PROJECT_ID],
        "DELETE",
        f"/api/v1/projects/{PROJECT_ID}",
        "delete project",
    ),
}

BLOCKED = [
    BlockedStepType(kind="script_bash", label="Bash Script", reason="explicit_deny", project="payments"),
    BlockedStepType(kind="http_request", label="REST API", reason="no_matching_allow", project="payments"),
]


def _backend_denial_body(path: str, operation: str) -> bytes:
    """Render the response exactly as the backend's denial handler does."""
    request = Request(
        {"type": "http", "scheme": "http", "server": ("test", 80), "path": path, "query_string": b"", "headers": []}
    )
    response = node_kind_write_denied_handler(request, NodeKindWriteDeniedError(operation, BLOCKED))
    assert response.status_code == 403
    return bytes(response.body)


def _run(args: list[str], body: bytes) -> tuple[Any, list[httpx.Request]]:
    sent: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(403, content=body, headers={"content-type": "application/problem+json"})

    from syntara_api_client.client import AuthenticatedClient

    def client_with_transport(base_url: str, token: str | None, *, needs_auth: bool) -> AuthenticatedClient:
        assert needs_auth
        assert token == "test-token"  # noqa: S105
        return AuthenticatedClient(
            base_url=f"{base_url}/api/v1", token=token, httpx_args={"transport": httpx.MockTransport(handler)}
        )

    with patch("orchestrator_cli.commands._create_client", side_effect=client_with_transport):
        result = CliRunner().invoke(app, ["--base-url", "http://test", "--token", "test-token", *args])
    return result, sent


@pytest.mark.parametrize("command", list(COMMANDS))
def test_write_command_reports_node_kind_denial_and_exits_non_zero(command: str) -> None:
    args, method, path, operation = COMMANDS[command]
    body = _backend_denial_body(path, operation)

    result, sent = _run(args, body)

    assert len(sent) == 1
    assert sent[0].method == method
    assert sent[0].url.path == path
    if command == "import":
        assert json.loads(sent[0].content)["is_import"] is True
    assert result.exit_code == 1, result.output
    assert result.exception is None or isinstance(result.exception, SystemExit)
    assert result.stdout == ""
    error = json.loads(result.stderr)
    assert error["status"] == 403
    assert error["error"] == json.loads(body)
    assert error["error"]["code"] == "NODE_KIND_WRITE_DENIED"
    assert error["error"]["blocked_step_types"] == [
        {"kind": "script_bash", "label": "Bash Script", "reason": "explicit_deny", "project": "payments"},
        {"kind": "http_request", "label": "REST API", "reason": "no_matching_allow", "project": "payments"},
    ]
    assert (
        f"You can't {operation}: Bash Script (write denied); REST API (no matching write grant)."
        == (error["error"]["detail"])
    )
