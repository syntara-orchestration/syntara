"""Contract tests for Syntara's shared-command HTTP transport."""

import json
from uuid import uuid4

import httpx
import pytest
from execution_plane_client.commands.bulk_work import WorkCancelBulk, WorkItemSelector

from syntara.execution_plane import client as client_module
from syntara.execution_plane.client import ExecutionPlaneHttpClient
from syntara.execution_plane.exceptions import (
    ExecutionPlaneInvalidResponseError,
    ExecutionPlaneRejectedError,
    ExecutionPlaneUnavailableError,
)


def cancellation():
    return WorkCancelBulk(selector=WorkItemSelector(work_item_ids=[uuid4()])).to_message(
        source_id="syntara-orchestration", destination_id="execution-plane", client_id="syntara-orchestration"
    )


@pytest.mark.asyncio
async def test_command_transport_sends_shared_envelope_and_checks_receipt(monkeypatch):
    message = cancellation()
    requests = []

    def handle(request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(202, json={"received": True, "message_id": str(message.message_id)})

    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(base_url="https://ep.example", transport=httpx.MockTransport(handle))
    async with client:
        receipt = await client.submit_command(message)
    assert receipt.message_id == message.message_id
    assert requests[0].method == "POST"
    assert requests[0].url.path == "/v1/commands"
    assert requests[0].headers["Authorization"] == "Bearer test-token"
    assert json.loads(requests[0].content) == message.model_dump(mode="json")
    assert "work.cancel_bulk" in client_module.EP_SCOPES.split()
    assert {"work.cancel", "work.delete"}.isdisjoint(client_module.EP_SCOPES.split())
    assert "work.execute" in client_module.EP_SCOPES.split()
    assert {"cluster.register", "cluster.update", "cluster.delete"} <= set(client_module.EP_SCOPES.split())
    assert "clusters:read" in client_module.EP_SCOPES.split()


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [{"received": True, "message_id": str(uuid4())}, {"status": "accepted"}])
async def test_command_transport_reports_invalid_or_unrelated_receipt(monkeypatch, body):
    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(
        base_url="https://ep.example", transport=httpx.MockTransport(lambda _: httpx.Response(202, json=body))
    )
    async with client:
        with pytest.raises(ExecutionPlaneInvalidResponseError):
            await client.submit_command(cancellation())


@pytest.mark.asyncio
async def test_conflict_preserves_status_for_work_recovery(monkeypatch):
    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(
        base_url="https://ep.example",
        transport=httpx.MockTransport(lambda _: httpx.Response(409, json={"detail": "Resource conflict"})),
    )
    async with client:
        with pytest.raises(ExecutionPlaneRejectedError) as error:
            await client.submit_command(cancellation())
    assert error.value.status_code == 409


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [408, 425, 429, 500, 502, 503, 504])
async def test_transport_classifies_retryable_http_failures(monkeypatch, status_code):
    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(
        base_url="https://ep.example",
        transport=httpx.MockTransport(lambda _: httpx.Response(status_code)),
    )
    async with client:
        with pytest.raises(ExecutionPlaneUnavailableError) as error:
            await client._request("GET", "/v1/work-items")
    assert error.value.status_code == status_code
    assert error.value.retryable is True
    assert isinstance(error.value.__cause__, httpx.HTTPStatusError)


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [400, 401, 403, 404, 405, 409, 410, 422])
async def test_transport_classifies_permanent_http_rejections(monkeypatch, status_code):
    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(
        base_url="https://ep.example",
        transport=httpx.MockTransport(lambda _: httpx.Response(status_code, json={"detail": "Rejected"})),
    )
    async with client:
        with pytest.raises(ExecutionPlaneRejectedError) as error:
            await client._request("GET", "/v1/work-items")
    assert error.value.status_code == status_code
    assert error.value.retryable is False
    assert isinstance(error.value.__cause__, httpx.HTTPStatusError)


@pytest.mark.asyncio
async def test_transport_classifies_invalid_json_as_non_retryable_invalid_response(monkeypatch):
    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(
        base_url="https://ep.example",
        transport=httpx.MockTransport(lambda _: httpx.Response(200, content=b"not-json")),
    )
    async with client:
        with pytest.raises(ExecutionPlaneInvalidResponseError) as error:
            await client._request("GET", "/v1/work-items")
    assert error.value.retryable is False
    assert isinstance(error.value.__cause__, ValueError)


@pytest.mark.asyncio
async def test_transport_classifies_invalid_receipt_as_non_retryable_invalid_response(monkeypatch):
    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(
        base_url="https://ep.example",
        transport=httpx.MockTransport(lambda _: httpx.Response(202, json={"received": True})),
    )
    async with client:
        with pytest.raises(ExecutionPlaneInvalidResponseError) as error:
            await client.submit_command(cancellation())
    assert error.value.retryable is False


@pytest.mark.asyncio
async def test_cluster_inventory_uses_actual_cluster_ids(monkeypatch):
    cluster_id = uuid4()
    integration_id = uuid4()
    requests = []

    def handle(request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(
            200,
            json={
                "resources": [{"id": str(cluster_id), "source_integration_id": str(integration_id)}],
                "next": None,
                "prev": None,
            },
        )

    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(base_url="https://ep.example", transport=httpx.MockTransport(handle))
    async with client:
        result = await client.list_clusters(limit=2)
    assert requests[0].url.path == "/v1/clusters"
    assert requests[0].url.params["limit"] == "2"
    assert result["resources"][0]["id"] == str(cluster_id)
    assert result["resources"][0]["source_integration_id"] == str(integration_id)


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["cancel", "delete"])
@pytest.mark.parametrize("field", ["work_item_ids", "project_id", "workflow_id", "execution_id"])
async def test_bulk_command_selector_wire_contract(monkeypatch, command, field):
    owner_id = uuid4()
    value = [str(owner_id)] if field == "work_item_ids" else str(owner_id)
    messages = []

    def handle(request) -> httpx.Response:
        message = json.loads(request.content)
        messages.append(message)
        return httpx.Response(202, json={"received": True, "message_id": message["message_id"]})

    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(base_url="https://ep.example", transport=httpx.MockTransport(handle))
    async with client:
        method = client.cancel_work_items if command == "cancel" else client.delete_work_items
        selector = {field: value} if field == "work_item_ids" else {"runtime_context": {field: value}}
        await method(selector=WorkItemSelector.model_validate(selector))
    assert len(messages) == 1
    assert messages[0]["command"]["command_type"] == f"work.{command}_bulk"
    assert messages[0]["command"]["command_revision"] == 1
    wire_selector = messages[0]["command"]["payload"]["selector"]
    assert {key: value for key, value in wire_selector.items() if value is not None} == selector
    assert f"work.{command}_bulk" in client_module.EP_SCOPES.split()


@pytest.mark.asyncio
async def test_default_cluster_conflict_preserves_code_and_message(monkeypatch):
    monkeypatch.setattr(client_module, "create_ep_service_token", lambda: "test-token")
    client = object.__new__(ExecutionPlaneHttpClient)
    client._client = httpx.AsyncClient(
        base_url="https://ep.example",
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                409, json={"detail": {"code": "DEFAULT_CLUSTER_PROTECTED", "message": "Default cluster is protected"}}
            )
        ),
    )
    async with client:
        with pytest.raises(ExecutionPlaneRejectedError) as error:
            await client.submit_command(cancellation())
    assert error.value.status_code == 409
    assert error.value.code == "DEFAULT_CLUSTER_PROTECTED"
    assert error.value.detail == "Default cluster is protected"


@pytest.mark.asyncio
@pytest.mark.parametrize("resource_kind", [None, "work_item"])
async def test_cluster_submission_reports_missing_or_wrong_resource(resource_kind):
    from unittest.mock import AsyncMock

    from execution_plane_client.commands.clusters import ClusterRegister
    from execution_plane_client.commands.results import TransportReceipt
    from execution_plane_client.protocol import ResourceReference

    from syntara.execution_plane.cluster_sync_commands import _submit

    cluster_id = uuid4()
    command = ClusterRegister(
        resource_id=cluster_id, name="cluster", endpoint="https://cluster.example.com", credential_ref=uuid4()
    )
    client = AsyncMock()
    client.submit_command.return_value = TransportReceipt(
        message_id=uuid4(),
        resource=ResourceReference(kind=resource_kind, resource_id=cluster_id) if resource_kind else None,
    )
    with pytest.raises(ExecutionPlaneInvalidResponseError, match="Invalid cluster command receipt"):
        await _submit(client, command, cluster_id)


class TestExecutionPlaneTransportGuards:
    """Direct construction must not bypass the settings validation."""

    def test_http_ep_url_is_refused_even_with_hand_built_settings(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """A hand-built settings object cannot make the client send the token in plaintext."""
        from syntara.core.config.base import Settings

        settings = Settings.model_construct(ep_api_url="http://execution-plane:8000", s2s_tls_enabled=True)
        monkeypatch.setattr(client_module, "get_settings", lambda: settings)
        with pytest.raises(ExecutionPlaneUnavailableError, match="requires an https ep_api_url"):
            ExecutionPlaneHttpClient()

    def test_tls_disabled_is_refused_even_with_hand_built_settings(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """An https URL without S2S TLS is still an unverified channel."""
        from syntara.core.config.base import Settings

        settings = Settings.model_construct(ep_api_url="https://execution-plane:8443", s2s_tls_enabled=False)
        monkeypatch.setattr(client_module, "get_settings", lambda: settings)
        with pytest.raises(ExecutionPlaneUnavailableError, match="S2S TLS enabled"):
            ExecutionPlaneHttpClient()

    def test_https_with_tls_enabled_builds_the_client(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """The valid combination still constructs (the mTLS context itself is lazy)."""
        from syntara.core.config.base import Settings

        settings = Settings.model_construct(ep_api_url="https://execution-plane:8443", s2s_tls_enabled=True)
        monkeypatch.setattr(client_module, "get_settings", lambda: settings)
        client = ExecutionPlaneHttpClient()
        assert client._client.base_url == "https://execution-plane:8443"
