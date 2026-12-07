"""Exercise ordinary JSON for global and project-owned service accounts."""

from __future__ import annotations

import os
from http import HTTPStatus
from typing import TYPE_CHECKING

import httpx
import pytest
from orchestrator_test_sdk.e2e import unique_name
from orchestrator_test_sdk.e2e.auth import local_user_login
from orchestrator_test_sdk.e2e.tls import e2e_ssl_context
from syntara_api_client.models.service_account_create import ServiceAccountCreate
from syntara_api_client.models.service_account_read import ServiceAccountRead

if TYPE_CHECKING:
    from orchestrator_test_sdk.factories import (
        AssignProjectRoleFactory,
        ProjectFactory,
        RoleFactory,
        UserFactory,
        UserRoleAssignmentFactory,
    )
    from syntara_api_client import AuthenticatedClient
    from syntara_api_client.api import SyntaraApiRegistry

pytestmark = [pytest.mark.e2e, pytest.mark.skipif(not os.getenv("APP_BASE_URL"), reason="Live API required")]

PATH = "/service_accounts"


def test_create_global_and_project_accounts(
    syntara_client: AuthenticatedClient,
    admin_api: SyntaraApiRegistry,
    create_project: ProjectFactory,
) -> None:
    project, _ = create_project(admin_api, "ownership")
    http = syntara_client.get_httpx_client()
    name = unique_name("ownership")
    created: list[str] = []
    owners: list[tuple[str, dict[str, str | None]]] = [
        ("omitted", {}),
        ("null", {"project_id": None}),
        ("project", {"project_id": str(project)}),
    ]
    try:
        for label, owner in owners:
            body = {"name": f"{name}-{label}", **owner}
            response = http.post(PATH, json=body)
            assert response.status_code == HTTPStatus.CREATED, response.text
            item = response.json()
            created.append(item["id"])
            assert response.headers["content-type"] == "application/json"
            assert item["project_id"] == owner.get("project_id")
            detail = f"{PATH}/{item['id']}"
            assert ServiceAccountRead.from_dict(http.get(detail).json()).project_id == (
                project if label == "project" else None
            )

        query = {"name[contains]": name, "include_total": "true", "limit": "1"}
        seen: set[str] = set()
        while True:
            page = http.get(PATH, params=query).json()
            assert page["total"] == 3
            seen.update(row["id"] for row in page["resources"])
            if not page["next"]:
                break
            assert page["next"] != query.get("cursor")
            query["cursor"] = page["next"]
        assert seen == set(created)
    finally:
        for account_id in created:
            http.delete(f"{PATH}/{account_id}").raise_for_status()


def test_global_permissions(
    syntara_base_url: str,
    syntara_client: AuthenticatedClient,
    admin_api: SyntaraApiRegistry,
    create_project: ProjectFactory,
    create_user: UserFactory,
    create_role: RoleFactory,
    assign_system_role: UserRoleAssignmentFactory,
    assign_project_role_to_user: AssignProjectRoleFactory,
) -> None:
    project, _ = create_project(admin_api, "global-scope")
    rotation_role = create_role(admin_api, "rotation", ["service_account:rotate_secret:any"])
    account = admin_api.service_accounts.create(body=ServiceAccountCreate(name=unique_name("global"))).assert_and_get()
    assert isinstance(account, ServiceAccountRead)
    assert account.project_id is None
    detail = f"{PATH}/{account.id}"
    http = syntara_client.get_httpx_client()
    try:
        cred = http.post(f"{detail}/credentials", json={"credential_type": "client_credentials"})
        cred.raise_for_status()
        rotate = f"{detail}/credentials/{cred.json()['id']}/rotate"
        for role in ("auditor", "project-admin", "project-auditor", "project-user", rotation_role):
            uid, username, password = create_user(admin_api, "sa-manager")
            if role.startswith("project-"):
                assign_project_role_to_user(admin_api, project, uid, role)
            else:
                assign_system_role(admin_api, uid, role)
            token = (
                local_user_login(syntara_base_url, username=username, password=password).assert_and_get().access_token
            )
            headers = {"Authorization": f"Bearer {token}"}
            with httpx.Client(
                base_url=f"{syntara_base_url}/api/v1", headers=headers, verify=e2e_ssl_context()
            ) as actor:
                read = actor.get(detail)
                assert read.status_code == (HTTPStatus.OK if role == "auditor" else HTTPStatus.FORBIDDEN)
                listed = actor.get(PATH, params={"name": account.name}).json()
                assert (str(account.id) in {sa["id"] for sa in listed["resources"]}) == (role == "auditor")
                rotated = actor.post(rotate, json={})
                assert rotated.status_code == (HTTPStatus.OK if role == rotation_role else HTTPStatus.FORBIDDEN)
                assert actor.post(f"{detail}/enable").status_code == HTTPStatus.FORBIDDEN
                assert actor.post(f"{detail}/disable").status_code == HTTPStatus.FORBIDDEN
                attempted = actor.post(PATH, json={"name": unique_name("denied")})
                assert attempted.status_code == HTTPStatus.FORBIDDEN
    finally:
        http.delete(detail).raise_for_status()
