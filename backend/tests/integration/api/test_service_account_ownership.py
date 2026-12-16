"""Ownership, visibility and delegation through the v1 service account API."""

from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from http import HTTPStatus
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.models import Project, Role, RoleAssignment
from syntara.core.models import User
from syntara.core.models.principal import Principal
from syntara.service_accounts.models.service_account import ServiceAccount, ServiceAccountStatus
from syntara.service_accounts.models.service_account_credential import ServiceAccountCredential

ACCOUNTS = "/api/v1/service_accounts"
GRANTS = "/api/v1/role_assignments"
pytestmark = pytest.mark.asyncio


async def test_ownership_filters_and_immutable_project(admin_client: AsyncClient, test_project_id: str) -> None:
    owned = await admin_client.post(ACCOUNTS, json={"name": "build", "project_id": test_project_id})
    shared = await admin_client.post(ACCOUNTS, json={"name": "shared"})
    assert owned.status_code == shared.status_code == HTTPStatus.CREATED
    owned_id, shared_id = owned.json()["id"], shared.json()["id"]
    assert shared.json()["project_id"] is None
    assert (
        await admin_client.patch(f"{ACCOUNTS}/{owned_id}", json={"project_id": None})
    ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert (
        await admin_client.patch(f"{ACCOUNTS}/{shared_id}", json={"project_id": test_project_id})
    ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert (await admin_client.patch(f"{ACCOUNTS}/{shared_id}", json={"name": "updated"})).json()["project_id"] is None
    scoped = await admin_client.get(ACCOUNTS, params={"project_id": test_project_id})
    assert {item["id"] for item in scoped.json()["resources"]} == {owned_id}
    other = await admin_client.post("/api/v1/projects", json={"name": "deploy"})
    assert other.status_code == HTTPStatus.CREATED
    foreign = await admin_client.post(ACCOUNTS, json={"name": "other-bot", "project_id": other.json()["id"]})
    assert foreign.status_code == HTTPStatus.CREATED
    query = {"available_for_project": test_project_id, "limit": "1", "include_total": "true", "sort": "name"}
    page = (await admin_client.get(ACCOUNTS, params=query)).json()
    assert page["total"] == 2
    assert page["resources"][0]["id"] == owned_id
    last = (await admin_client.get(ACCOUNTS, params={**query, "cursor": page["next"]})).json()
    assert last["resources"][0]["id"] == shared_id
    assert last["next"] is None


async def test_project_admin_can_manage_owned_accounts_only(
    admin_client: AsyncClient,
    admin_user: User,
    test_db_session: AsyncSession,
    test_project_id: str,
    user_factory: Callable[..., Awaitable[User]],
    auth_as: Callable[[User], None],
) -> None:
    owner = await user_factory()
    other = Project(name="other", labels={})
    test_db_session.add(other)
    await test_db_session.flush()
    test_db_session.add(
        RoleAssignment(principal_id=owner.id, role_name="project-admin", project_id=UUID(test_project_id))
    )
    await test_db_session.commit()
    shared = (await admin_client.post(ACCOUNTS, json={"name": "shared"})).json()["id"]
    foreign = (await admin_client.post(ACCOUNTS, json={"name": "foreign", "project_id": str(other.id)})).json()["id"]
    auth_as(owner)
    owned = await admin_client.post(ACCOUNTS, json={"name": "owned", "project_id": test_project_id})
    assert owned.status_code == HTTPStatus.CREATED
    assert (await admin_client.post(ACCOUNTS, json={"name": "global"})).status_code == HTTPStatus.FORBIDDEN
    for hidden in (foreign, shared):
        assert (await admin_client.get(f"{ACCOUNTS}/{hidden}")).status_code == HTTPStatus.FORBIDDEN
    visible = await admin_client.get(ACCOUNTS, params={"available_for_project": test_project_id})
    assert {item["id"] for item in visible.json()["resources"]} == {owned.json()["id"]}
    grant = await admin_client.post(GRANTS, json={"principal_id": owned.json()["id"], "role_name": "admin"})
    assert grant.status_code == HTTPStatus.FORBIDDEN

    shared_path = f"{ACCOUNTS}/{shared}"
    rename = {"name": "renamed"}
    assert (await admin_client.patch(shared_path, json=rename)).status_code == HTTPStatus.FORBIDDEN
    assert (await admin_client.delete(shared_path)).status_code == HTTPStatus.FORBIDDEN
    assert (await admin_client.post(f"{shared_path}/disable")).status_code == HTTPStatus.FORBIDDEN

    auth_as(admin_user)
    unchanged = (await admin_client.get(shared_path)).json()
    assert unchanged["name"] == "shared"
    assert unchanged["status"] == ServiceAccountStatus.ACTIVE
    disabled = await admin_client.post(f"{shared_path}/disable")
    assert disabled.status_code == HTTPStatus.OK
    assert disabled.json()["status"] == ServiceAccountStatus.DISABLED

    auth_as(owner)
    assert (await admin_client.post(f"{shared_path}/enable")).status_code == HTTPStatus.FORBIDDEN

    auth_as(admin_user)
    assert (await admin_client.get(shared_path)).json()["status"] == ServiceAccountStatus.DISABLED
    renamed = await admin_client.patch(shared_path, json=rename)
    assert renamed.status_code == HTTPStatus.OK
    assert renamed.json()["name"] == rename["name"]
    enabled = await admin_client.post(f"{shared_path}/enable")
    assert enabled.status_code == HTTPStatus.OK
    assert enabled.json()["status"] == ServiceAccountStatus.ACTIVE
    assert (await admin_client.delete(shared_path)).status_code == HTTPStatus.NO_CONTENT


@pytest.mark.parametrize(
    ("role_name", "can_read_owned", "can_read_global"),
    [("project-user", False, False), ("project-auditor", True, False), ("auditor", True, True)],
)
async def test_account_read_scope(
    admin_client: AsyncClient,
    test_db_session: AsyncSession,
    test_project_id: str,
    user_factory: Callable[..., Awaitable[User]],
    auth_as: Callable[[User], None],
    role_name: str,
    *,
    can_read_owned: bool,
    can_read_global: bool,
) -> None:
    owned = (await admin_client.post(ACCOUNTS, json={"name": "owned", "project_id": test_project_id})).json()["id"]
    shared = (await admin_client.post(ACCOUNTS, json={"name": "shared"})).json()["id"]
    reader = await user_factory()
    scope = UUID(test_project_id) if role_name.startswith("project-") else None
    test_db_session.add(RoleAssignment(principal_id=reader.id, role_name=role_name, project_id=scope))
    await test_db_session.commit()
    auth_as(reader)
    page = await admin_client.get(ACCOUNTS, params={"available_for_project": test_project_id, "include_total": "true"})
    assert page.status_code == HTTPStatus.OK
    expected = {uid for uid, readable in ((owned, can_read_owned), (shared, can_read_global)) if readable}
    assert {item["id"] for item in page.json()["resources"]} == expected
    assert page.json()["total"] == len(expected)
    for uid in (owned, shared):
        detail = await admin_client.get(f"{ACCOUNTS}/{uid}")
        assert detail.status_code == (HTTPStatus.OK if uid in expected else HTTPStatus.FORBIDDEN)


async def test_global_create_policy_does_not_authorize_credential_issuance(
    admin_client: AsyncClient,
    test_db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    auth_as: Callable[[User], None],
) -> None:
    creator = await user_factory()
    role = Role(name="account-creator", policy_names=["service_account:create:any"])
    test_db_session.add(role)
    await test_db_session.flush()
    test_db_session.add(RoleAssignment(principal_id=creator.id, role_name=role.name))
    await test_db_session.commit()
    auth_as(creator)
    response = await admin_client.post(ACCOUNTS, json={"name": "global", "project_id": None})
    assert response.status_code == HTTPStatus.CREATED
    uid = response.json()["id"]
    issuance = await admin_client.post(f"{ACCOUNTS}/{uid}/credentials", json={"credential_type": "client_credentials"})
    assert issuance.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.parametrize("global_account", [True, False])
async def test_existing_credential_follows_system_grant_and_revocation(
    jwt_client: AsyncClient,
    test_project_id: str,
    test_db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    *,
    global_account: bool,
) -> None:
    @asynccontextmanager
    async def middleware_session() -> AsyncIterator[AsyncSession]:
        yield test_db_session

    monkeypatch.setattr("syntara.auth.middleware.AsyncSessionLocal", middleware_session)
    owner = {} if global_account else {"project_id": test_project_id}
    created = await jwt_client.post(ACCOUNTS, json={"name": "api-reader", **owner})
    assert created.status_code == HTTPStatus.CREATED
    account_id = created.json()["id"]
    issued = await jwt_client.post(
        f"{ACCOUNTS}/{account_id}/credentials", json={"credential_type": "client_credentials"}
    )
    assert issued.status_code == HTTPStatus.CREATED
    credential = issued.json()
    response = await jwt_client.post(
        "/api/v1/auth/token",
        data={
            "grant_type": "client_credentials",
            "client_id": credential["identifier"],
            "client_secret": credential["client_secret"],
        },
    )
    assert response.status_code == HTTPStatus.OK
    headers = {"Authorization": f"Bearer {response.json()['access_token']}"}
    assert (await jwt_client.get(f"{ACCOUNTS}/{account_id}", headers=headers)).status_code == HTTPStatus.FORBIDDEN
    grant = await jwt_client.post(GRANTS, json={"principal_id": account_id, "role_name": "auditor"})
    assert grant.status_code == HTTPStatus.CREATED
    assert (await jwt_client.get(f"{ACCOUNTS}/{account_id}", headers=headers)).status_code == HTTPStatus.OK
    assert (await jwt_client.delete(f"{GRANTS}/{grant.json()['id']}")).status_code == HTTPStatus.NO_CONTENT
    assert (await jwt_client.get(f"{ACCOUNTS}/{account_id}", headers=headers)).status_code == HTTPStatus.FORBIDDEN


async def test_downgrade_restores_mandatory_ownership_when_no_global_accounts(
    admin_client: AsyncClient, test_db_session: AsyncSession, test_project_id: str
) -> None:
    from importlib import import_module

    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import text
    from sqlalchemy.engine import Connection

    migration = import_module(
        "syntara.core.database.migrations.versions.51b91cffe64c_make_service_account_project_optional"
    )

    def migrate(conn: Connection, direction: Callable[[], None]) -> None:
        with Operations.context(MigrationContext.configure(conn)):
            direction()

    await (await test_db_session.connection()).run_sync(migrate, migration.downgrade)
    account = (await admin_client.post(ACCOUNTS, json={"name": "legacy", "project_id": test_project_id})).json()
    credential = (
        await admin_client.post(
            f"{ACCOUNTS}/{account['id']}/credentials", json={"credential_type": "client_credentials"}
        )
    ).json()
    grant = (await admin_client.post(GRANTS, json={"principal_id": account["id"], "role_name": "auditor"})).json()
    await (await test_db_session.connection()).run_sync(migrate, migration.upgrade)

    connection = await test_db_session.connection()
    await connection.run_sync(migrate, migration.downgrade)
    is_nullable = await connection.scalar(
        text(
            "SELECT is_nullable FROM information_schema.columns WHERE table_schema = current_schema() "
            "AND table_name = 'service_accounts' AND column_name = 'project_id'"
        )
    )
    assert is_nullable == "NO"
    assert (await admin_client.get(f"{ACCOUNTS}/{account['id']}")).json()["project_id"] == test_project_id
    assert (await admin_client.get(f"{ACCOUNTS}/{account['id']}/credentials/{credential['id']}")).json()[
        "identifier"
    ] == credential["identifier"]
    assert (await admin_client.get(f"{GRANTS}/{grant['id']}")).json()["principal_id"] == account["id"]


async def test_downgrade_refuses_when_global_accounts_exist(
    admin_client: AsyncClient, test_db_session: AsyncSession, test_project_id: str
) -> None:
    from importlib import import_module

    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy.engine import Connection

    migration = import_module(
        "syntara.core.database.migrations.versions.51b91cffe64c_make_service_account_project_optional"
    )

    def migrate(conn: Connection, direction: Callable[[], None]) -> None:
        with Operations.context(MigrationContext.configure(conn)):
            direction()

    created = await admin_client.post(ACCOUNTS, json={"name": "global"})
    assert created.status_code == HTTPStatus.CREATED
    global_id = created.json()["id"]
    issued = await admin_client.post(
        f"{ACCOUNTS}/{global_id}/credentials", json={"credential_type": "client_credentials"}
    )
    system_grant = await admin_client.post(GRANTS, json={"principal_id": global_id, "role_name": "auditor"})
    project_grant = await admin_client.post(
        GRANTS, json={"principal_id": global_id, "role_name": "project-auditor", "project_id": test_project_id}
    )
    assert issued.status_code == system_grant.status_code == project_grant.status_code == HTTPStatus.CREATED

    connection = await test_db_session.connection()
    with pytest.raises(RuntimeError, match="global service account"):
        await connection.run_sync(migrate, migration.downgrade)

    assert await test_db_session.get(ServiceAccount, UUID(global_id), populate_existing=True) is not None
    assert (
        await test_db_session.get(ServiceAccountCredential, UUID(issued.json()["id"]), populate_existing=True)
        is not None
    )
    for kept_grant in (system_grant, project_grant):
        assert (
            await test_db_session.get(RoleAssignment, UUID(kept_grant.json()["id"]), populate_existing=True) is not None
        )
    assert await test_db_session.get(Principal, UUID(global_id), populate_existing=True) is not None
