"""Exercise the v1 collection boundary with HTTP and non-HTTP rows in the same database."""

from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient

LEGACY = "/api/v1/integrations"
HTTP = "/api/v1/http_integrations"
CATALOG = "/api/v1/integration_catalog"


@pytest.mark.asyncio
async def test_http_resource_and_legacy_collection(
    auth_client: AsyncClient, http_bearer_token_credential_id: UUID
) -> None:
    prefix = f"collection-{uuid4().hex}"
    payload = {
        "name": f"{prefix}-http",
        "integration_type": "http",
        "configuration": {"integration_type": "http", "base_url": "https://example.com"},
        "management_credential_id": str(http_bearer_token_credential_id),
    }
    legacy_payload = {
        "name": f"{prefix}-mcp",
        "integration_type": "mcp_server",
        "configuration": {"integration_type": "mcp_server", "base_url": "https://example.com"},
    }
    assert (await auth_client.post(LEGACY, json=payload)).status_code == 422
    assert (await auth_client.post(HTTP, json=legacy_payload)).status_code == 422
    http_result = await auth_client.post(HTTP, json=payload)
    assert http_result.status_code == 201, http_result.text
    legacy_result = await auth_client.post(LEGACY, json=legacy_payload)
    assert legacy_result.status_code == 201, legacy_result.text
    http_id, legacy_id = http_result.json()["id"], legacy_result.json()["id"]

    for collection, expected_id, foreign_id in [(HTTP, http_id, legacy_id), (LEGACY, legacy_id, http_id)]:
        page = await auth_client.get(collection, params={"name[contains]": prefix, "limit": 1, "include_total": True})
        assert page.status_code == 200, page.text
        assert page.json()["total"] == 1
        assert [item["id"] for item in page.json()["resources"]] == [expected_id]
        assert page.json()["next"] is None
        assert (await auth_client.get(f"{collection}/{expected_id}")).status_code == 200
        foreign = f"{collection}/{foreign_id}"
        assert (await auth_client.get(foreign)).status_code == 404
        assert (await auth_client.patch(foreign, json={"enabled": False})).status_code == 404
        assert (await auth_client.delete(foreign)).status_code == 404

    catalog = await auth_client.get(CATALOG, params={"name[contains]": prefix, "include_total": True})
    assert catalog.json()["total"] == 2
    assert {item["id"] for item in catalog.json()["resources"]} == {http_id, legacy_id}
    updated = await auth_client.patch(f"{HTTP}/{http_id}", json={"enabled": False})
    assert updated.status_code == 200
    assert (await auth_client.get(f"{CATALOG}/{http_id}")).json()["enabled"] is False
    assert (await auth_client.delete(f"{HTTP}/{http_id}")).status_code == 204
    assert (await auth_client.get(f"{HTTP}/{http_id}")).status_code == 404
    assert (await auth_client.delete(f"{LEGACY}/{legacy_id}")).status_code == 204
