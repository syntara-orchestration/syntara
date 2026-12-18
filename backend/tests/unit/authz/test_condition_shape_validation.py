"""Policy routes refuse label condition values that are not objects of strings."""

from collections.abc import Iterator
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.dependencies import PermissionChecker
from syntara.authz.exceptions import InvalidConditionError
from syntara.authz.models.policy import Policy
from syntara.authz.policy_router import get_policy_service, router
from syntara.authz.resource_actions import get_resource_actions
from syntara.authz.router import get_resource_actions as resource_actions_endpoint
from syntara.authz.services.policy_service import PolicyService
from syntara.core.exception_registry import register_exceptions
from syntara.core.models import User
from syntara.core.router_discovery import iter_api_routes


@pytest.fixture
def policy_client(monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[TestClient, PolicyService, AsyncMock]]:
    """Bypass authentication and database I/O, retaining routing and validation."""
    session = AsyncMock(spec=AsyncSession)
    service = PolicyService(session, User(id=uuid4(), username="author", email="author@example.com"))
    policy = Policy(id=uuid4(), name="policy", statements=[], labels={})
    monkeypatch.setattr(service, "get_policy", AsyncMock(return_value=policy))
    monkeypatch.setattr(service, "_check_name_conflict", AsyncMock())
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_policy_service] = lambda: service
    for route in iter_api_routes(app):
        for dependency in route.dependencies:
            if isinstance(dependency.dependency, PermissionChecker):
                app.dependency_overrides[dependency.dependency] = lambda: None
    app.state.resource_actions = get_resource_actions()
    app.get("/authz/resource_actions")(resource_actions_endpoint)
    register_exceptions(app)
    with TestClient(app) as client:
        yield client, service, session


@pytest.mark.parametrize("method", ["POST", "PATCH", "PUT"])
@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("user_labels", "x"),
        ("user_labels_not", "x"),
        ("resource_labels", "x"),
        ("resource_labels_not", "x"),
        ("resource_labels", ["team"]),
        ("user_labels_not", {"team": ["platform"]}),
        ("user_labels_not", 5),
    ],
)
def test_non_object_condition_value_is_refused(
    policy_client: tuple[TestClient, PolicyService, AsyncMock],
    method: str,
    key: str,
    value: object,
) -> None:
    """Create and update refuse a label condition that is not an object of strings."""
    client, _, session = policy_client
    response = client.request(
        method,
        "/policies" if method == "POST" else f"/policies/{uuid4()}",
        json={
            "name": "policy",
            "statements": [
                {"effect": "allow", "scope": "any", "actions": ["workflow:read"], "conditions": {key: value}}
            ],
        },
    )
    assert response.status_code == 422
    assert response.json()["code"] == "INVALID_POLICY_CONDITION"
    assert f"Condition '{key}' must be an object of strings" in response.json()["detail"]
    session.commit.assert_not_called()


@pytest.mark.asyncio
async def test_direct_service_call_refuses_non_object_condition(
    policy_client: tuple[TestClient, PolicyService, AsyncMock],
) -> None:
    """Callers that bypass the routes get the same refusal."""
    _, service, session = policy_client
    with pytest.raises(InvalidConditionError):
        await service.create_policy(
            "policy",
            [
                {
                    "effect": "allow",
                    "scope": "any",
                    "actions": ["workflow:read"],
                    "conditions": {"user_labels_not": "x"},
                }
            ],
        )
    session.commit.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("conditions", [["kind"], "kind"])
async def test_direct_service_call_refuses_non_object_conditions(
    policy_client: tuple[TestClient, PolicyService, AsyncMock],
    conditions: object,
) -> None:
    """Callers that bypass the routes get the same refusal for conditions that are not an object."""
    _, service, session = policy_client
    with pytest.raises(InvalidConditionError, match="Conditions must be an object"):
        await service.create_policy(
            "policy",
            [
                {
                    "effect": "allow",
                    "scope": "any",
                    "actions": ["workflow:read"],
                    "conditions": conditions,
                }
            ],
        )
    session.commit.assert_not_called()


@pytest.mark.parametrize("method", ["POST", "PATCH", "PUT"])
def test_object_of_strings_conditions_are_accepted(
    policy_client: tuple[TestClient, PolicyService, AsyncMock],
    method: str,
) -> None:
    """Label conditions that are objects of strings keep working on every action."""
    client, _, session = policy_client
    conditions = {
        "user_labels": {"team": "platform"},
        "user_labels_not": {"env": "dev"},
        "resource_labels": {"kind": "script"},
        "resource_labels_not": {"kind": "approval"},
    }
    response = client.request(
        method,
        "/policies" if method == "POST" else f"/policies/{uuid4()}",
        json={
            "name": "policy",
            "statements": [{"effect": "allow", "scope": "any", "actions": ["workflow:read"], "conditions": conditions}],
        },
    )
    assert response.status_code == (201 if method == "POST" else 200)
    assert response.json()["statements"][0]["conditions"] == conditions
    session.commit.assert_awaited_once()


@pytest.mark.parametrize("method", ["POST", "PATCH", "PUT"])
def test_condition_keys_outside_the_label_set_keep_their_own_shape(
    policy_client: tuple[TestClient, PolicyService, AsyncMock],
    method: str,
) -> None:
    """Only the label condition keys are checked; other condition keys pass through."""
    client, _, session = policy_client
    conditions = {"resource_metadata": {"kind": 3}}
    response = client.request(
        method,
        "/policies" if method == "POST" else f"/policies/{uuid4()}",
        json={
            "name": "policy",
            "statements": [{"effect": "allow", "scope": "any", "actions": ["workflow:read"], "conditions": conditions}],
        },
    )
    assert response.status_code == (201 if method == "POST" else 200)
    assert response.json()["statements"][0]["conditions"] == conditions
    session.commit.assert_awaited_once()
