"""Unit tests for the step-type permissions router.

The endpoint function is exercised directly; the policy evaluation and the
project lookup are replaced with doubles.
"""

from __future__ import annotations

from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi.routing import APIRoute
from pydantic_core import PydanticUndefined

from syntara.authz.engine import AuthzRequest, AuthzResult
from syntara.authz.exceptions import ProjectNotFoundError
from syntara.core.syntara_router import _NoPermissionSentinel
from syntara.workflows import step_types_router as module
from syntara.workflows.step_types_router import StepTypePermissionRead

if TYPE_CHECKING:
    from collections.abc import Iterator


def _user() -> MagicMock:
    user = MagicMock()
    user.id = uuid4()
    user.username = "author"
    user.labels = {}
    user.authz_metadata = {}
    return user


def _result(
    *,
    allowed: bool = True,
    denied: bool = False,
    denied_by: str = "",
    effective_policies: list[dict[str, object]] | None = None,
) -> AuthzResult:
    return AuthzResult(
        allowed=allowed,
        denied=denied,
        matched_policy="",
        denial_reason="policy_deny" if denied else "",
        denied_by=denied_by,
        effective_policies=effective_policies or [],
    )


def _route(method: str, path: str) -> APIRoute:
    for route in module.router.routes:
        if isinstance(route, APIRoute) and route.path == path and method in (route.methods or ()):
            return route
    msg = f"route not found: {method} {path}"
    raise AssertionError(msg)


def _dependency_instances(route: APIRoute) -> Iterator[object]:
    for dep in route.dependencies:
        yield dep.dependency


class TestRouteWiring:
    """Route metadata and access control are declared as the standard requires."""

    def test_prefix_is_top_level(self) -> None:
        """The prefix is /step_types, not /workflows/step_types, to avoid shadowing."""
        assert module.router.prefix == "/step_types"

    def test_list_route_is_authenticated_only(self) -> None:
        route = _route("GET", "/step_types")
        assert any(isinstance(dep, _NoPermissionSentinel) for dep in _dependency_instances(route))
        assert route.operation_id == "list_step_types"

    def test_no_kill_switch_write_route(self) -> None:
        """The 1750-era PUT /{kind}/enabled kill switch is not ported (P6)."""
        paths = [route.path for route in module.router.routes if isinstance(route, APIRoute)]
        assert paths == ["/step_types"]

    def test_project_id_is_a_required_query_parameter(self) -> None:
        route = _route("GET", "/step_types")
        params = {param.alias: param for param in route.dependant.query_params}
        assert "project_id" in params
        assert params["project_id"].default is PydanticUndefined


class TestListStepTypes:
    """GET /step_types reports the registry plus the caller's own verdicts."""

    async def _call(self, results: dict[str, AuthzResult]) -> list[StepTypePermissionRead]:
        user = _user()

        async def fake_authorize_resolved(_evaluator: object, request: AuthzRequest, **_kwargs: object) -> AuthzResult:
            return results.get(request.resource_labels["kind"], _result(allowed=True))

        async def fake_resolve(_db: object, _user_id: object, action_filter: str = "") -> list[dict[str, object]]:
            assert action_filter == module.ACTION_FILTER
            return []

        async def fake_groups(_db: object, _user_id: object) -> list[dict[str, object]]:
            return []

        with (
            patch.object(module, "authorize_resolved", fake_authorize_resolved),
            patch.object(module, "resolve_effective_policies", fake_resolve),
            patch.object(module, "resolve_user_groups", fake_groups),
            patch.object(module, "_project_name", AsyncMock(return_value="payments")),
        ):
            entries = await module.list_step_types(uuid4(), AsyncMock(), user, MagicMock())
        return [StepTypePermissionRead.model_validate(entry) for entry in entries]

    async def test_policies_and_groups_resolve_once_for_every_kind(self) -> None:
        """One palette open costs one policy resolution, not one per kind (review: N+1)."""
        user = _user()
        resolve_calls = []

        async def fake_resolve(_db: object, _user_id: object, action_filter: str = "") -> list[dict[str, object]]:
            resolve_calls.append(action_filter)
            return []

        async def fake_groups(_db: object, _user_id: object) -> list[dict[str, object]]:
            resolve_calls.append("groups")
            return []

        with (
            patch.object(module, "authorize_resolved", AsyncMock(return_value=_result(allowed=True))),
            patch.object(module, "resolve_effective_policies", fake_resolve),
            patch.object(module, "resolve_user_groups", fake_groups),
            patch.object(module, "_project_name", AsyncMock(return_value="payments")),
        ):
            await module.list_step_types(uuid4(), AsyncMock(), user, MagicMock())

        assert resolve_calls == [module.ACTION_FILTER, "groups"]

    async def test_lists_every_grantable_kind_in_registry_order(self) -> None:
        response = await self._call({})
        assert [entry.kind for entry in response] == list(module._ALL_GRANTABLE_KINDS)
        assert "internal_activity" not in {entry.kind for entry in response}

    async def test_categories_follow_the_registry(self) -> None:
        response = await self._call({})
        by_kind = {entry.kind: entry for entry in response}
        assert by_kind["manual_trigger"].category == "trigger"
        assert by_kind["condition"].category == "flow_control"
        assert by_kind["script_python"].category == "action"
        assert by_kind["script_bash"].category == "action"

    async def test_allowed_kind_has_no_blocked_by(self) -> None:
        response = await self._call({"script_bash": _result(allowed=True)})
        by_kind = {entry.kind: entry for entry in response}
        assert by_kind["script_bash"].can_write is True
        assert by_kind["script_bash"].blocked_by is None

    async def test_blocked_kind_names_the_step_type_only(self) -> None:
        """The Blocked step type carries kind, label and scope; policy attribution stays in audit events (R11)."""
        script = _result(allowed=False, denied=True, denied_by="no-bash")
        response = await self._call({"script_bash": script})
        blocked = {entry.kind: entry for entry in response}["script_bash"].blocked_by
        assert blocked is not None
        assert blocked.kind == "script_bash"
        assert blocked.label == "Bash Script"
        assert set(blocked.model_dump()) == {"kind", "label", "is_project_scoped"}

    async def test_missing_allow_also_blocks(self) -> None:
        response = await self._call({"script_bash": _result(allowed=False)})
        blocked = {entry.kind: entry for entry in response}["script_bash"].blocked_by
        assert blocked is not None
        assert blocked.label == "Bash Script"

    async def test_unknown_project_is_rejected(self) -> None:
        with patch.object(module, "_project_name", AsyncMock(side_effect=ProjectNotFoundError("nope"))):
            with pytest.raises(ProjectNotFoundError):
                await module.list_step_types(uuid4(), AsyncMock(), _user(), MagicMock())
