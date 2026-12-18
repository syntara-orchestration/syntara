"""Step-type denial provenance, distinct-kind evaluation and public error safety."""

import json
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from starlette.requests import Request

from syntara.authz.audit.authorization_denied import AuthorizationDeniedHandler
from syntara.authz.engine import AuthzResult
from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.core.constants import FieldLimits
from syntara.core.models import User
from syntara.workflows.error_handlers import node_kind_write_denied_handler
from syntara.workflows.exceptions import NodeKindWriteDeniedError
from syntara.workflows.models.node_permission import BlockedStepType, WorkflowWriteForbiddenProblemDetail
from syntara.workflows.node_kinds import REGISTERED_NODE_KINDS
from syntara.workflows.node_permissions import check_node_kind_write_permission, node_kind_denial


def _result(*, allowed=False, denied=False, identifier="", policies=None) -> AuthzResult:
    return AuthzResult(allowed, denied, "", "", identifier, policies or [])


def test_forbidden_schema_preserves_required_error_fields():
    schema = WorkflowWriteForbiddenProblemDetail.model_json_schema()
    assert set(schema["required"]) == {"type", "title", "detail", "code", "retryable"}
    assert {"blocked_step_types", "is_project_scoped"} <= schema["properties"].keys()


def test_long_step_type_denial_still_returns_a_problem_response():
    kind = "x" * (FieldLimits.DESCRIPTION_MAX_LENGTH + 1)
    blocked = BlockedStepType(kind=kind, label=kind, reason="no_matching_allow", project="payments")
    request = Request({"type": "http", "scheme": "https", "server": ("test", 443), "path": "/workflows", "headers": []})
    response = node_kind_write_denied_handler(request, NodeKindWriteDeniedError("save workflow", [blocked]))
    body = json.loads(bytes(response.body))
    assert response.status_code == 403
    assert len(body["detail"]) == FieldLimits.DESCRIPTION_MAX_LENGTH
    assert body["blocked_step_types"][0]["kind"] == kind


@pytest.mark.parametrize(("scope", "project"), [("any", None), ("project", "payments")])
def test_denial_uses_exact_effective_statement(scope, project):
    result = _result(
        denied=True,
        identifier="mixed/1@payments",
        policies=[
            {"name": "mixed/0", "policy_name": "mixed", "scope": "any"},
            {"name": "mixed/1@payments", "policy_name": "mixed", "scope": scope, "project": project},
        ],
    )
    denial = node_kind_denial("script_bash", "payments", result)
    assert denial.policy == "mixed"
    assert denial.scope == scope
    assert denial.blocked.project == "payments"
    assert denial.blocked.reason == "explicit_deny"


def test_missing_allow_has_no_policy_attribution():
    denial = node_kind_denial("script_bash", "payments", _result())
    assert denial.policy is None
    assert denial.scope is None
    assert denial.blocked.reason == "no_matching_allow"
    assert denial.blocked.project == "payments"
    assert node_kind_denial("script_bash", "payments", _result(allowed=True)) is None


@pytest.mark.parametrize(
    ("second_scope", "second_project", "is_project_scoped"),
    [("project", "payments", True), ("any", None, False), ("project", None, False), (None, None, False)],
)
@pytest.mark.parametrize("operation", ["import workflow", "save workflow", "delete project"])
async def test_write_denial_qualifies_only_when_every_denied_type_is_project_scoped(
    operation: str, second_scope: str | None, second_project: str | None, *, is_project_scoped: bool
) -> None:
    db = AsyncMock()
    db.scalar.return_value = "payments"
    user = User(id=uuid4(), username="author")
    results = []
    for identifier, scope, project in [("script_bash", "project", "payments"), ("wait", second_scope, second_project)]:
        if scope is None:
            results.append(_result())
            continue
        result = _result(
            denied=True,
            identifier=identifier,
            policies=[{"name": identifier, "scope": scope, "project": project}],
        )
        result.denying_statements = (identifier,)
        results.append(result)
    with (
        patch("syntara.workflows.node_permissions.resolve_effective_policies", AsyncMock(return_value=[])),
        patch("syntara.workflows.node_permissions.resolve_user_groups", AsyncMock(return_value=[])),
        patch("syntara.workflows.node_permissions.authorize_resolved", AsyncMock(side_effect=results)),
        patch("syntara.workflows.node_permissions.AuditEventDispatcher.dispatch"),
        pytest.raises(NodeKindWriteDeniedError) as raised,
    ):
        await check_node_kind_write_permission(
            db,
            MagicMock(),
            user,
            [{"nodes": [{"type": "script_bash"}, {"type": "wait"}]}],
            project_id=uuid4(),
            operation=operation,
        )
    request = Request({"type": "http", "scheme": "https", "server": ("test", 443), "path": "/workflows", "headers": []})
    response = node_kind_write_denied_handler(request, raised.value)
    body = json.loads(bytes(response.body))
    assert body["is_project_scoped"] is is_project_scoped
    assert ("in this project" in body["detail"]) is is_project_scoped


@pytest.mark.parametrize("kind", sorted(REGISTERED_NODE_KINDS))
async def test_every_kind_is_checked_once_and_audited_without_public_policy_details(kind):
    db = AsyncMock()
    db.scalar.return_value = "payments"
    user = User(id=uuid4(), username="author")
    definition = {"nodes": [{"type": kind}, {"type": kind}], "triggers": [{"type": kind}]}
    result = _result(
        denied=True,
        identifier="secret-policy/1",
        policies=[
            {"name": "secret-policy/1", "policy_name": "secret-policy", "scope": "project", "project": "payments"}
        ],
    )
    with (
        patch("syntara.workflows.node_permissions.resolve_effective_policies", AsyncMock(return_value=[])),
        patch("syntara.workflows.node_permissions.resolve_user_groups", AsyncMock(return_value=[])),
        patch("syntara.workflows.node_permissions.authorize_resolved", AsyncMock(return_value=result)) as authorize,
        patch("syntara.workflows.node_permissions.AuditEventDispatcher.dispatch") as dispatch,
        pytest.raises(NodeKindWriteDeniedError) as raised,
    ):
        await check_node_kind_write_permission(
            db, MagicMock(), user, [definition, definition], project_id=uuid4(), operation="save workflow"
        )
    authorize.assert_awaited_once()
    assert authorize.call_args.args[1].resource_labels == {"kind": kind}
    event = dispatch.call_args.args[0]
    audit = AuthorizationDeniedHandler().handle(event)
    assert audit.structured_data.denied_by == "secret-policy"
    assert audit.structured_data.scope == "project"
    assert audit.structured_data.kind == kind
    assert audit.structured_data.project == "payments"
    request = Request({"type": "http", "scheme": "https", "server": ("test", 443), "path": "/workflows", "headers": []})
    response = node_kind_write_denied_handler(request, raised.value)
    assert response.status_code == 403
    body = json.loads(bytes(response.body))
    assert body["code"] == "NODE_KIND_WRITE_DENIED"
    assert body["blocked_step_types"][0]["kind"] == kind
    assert "save workflow" in body["detail"]
    assert "secret-policy" not in response.body.decode()
    assert "scope" not in body["blocked_step_types"][0]
    assert "policy" not in body["blocked_step_types"][0]


@pytest.mark.parametrize("evaluator", [None, MagicMock()])
async def test_evaluator_unavailable_fails_closed(evaluator):
    db = AsyncMock()
    db.scalar.return_value = "payments"
    user = User(id=uuid4(), username="author")
    with (
        patch("syntara.workflows.node_permissions.resolve_effective_policies", AsyncMock(return_value=[])),
        patch("syntara.workflows.node_permissions.resolve_user_groups", AsyncMock(return_value=[])),
        patch("syntara.workflows.node_permissions.authorize_resolved", AsyncMock(side_effect=RuntimeError("offline"))),
        patch("syntara.workflows.node_permissions.AuditEventDispatcher.dispatch") as dispatch,
        pytest.raises(AuthorizationDeniedError, match="unavailable"),
    ):
        await check_node_kind_write_permission(
            db, evaluator, user, [{"nodes": [{"type": "script_bash"}]}], project_id=uuid4(), operation="save workflow"
        )
    assert dispatch.call_args.args[0].context["reason"] == "evaluation_unavailable"


async def test_policy_resolution_failure_fails_closed():
    db = AsyncMock()
    db.scalar.return_value = "payments"
    user = User(id=uuid4(), username="author")
    with (
        patch(
            "syntara.workflows.node_permissions.resolve_effective_policies",
            AsyncMock(side_effect=RuntimeError("database offline")),
        ),
        patch("syntara.workflows.node_permissions.AuditEventDispatcher.dispatch") as dispatch,
        pytest.raises(AuthorizationDeniedError, match="unavailable"),
    ):
        await check_node_kind_write_permission(
            db, MagicMock(), user, [{"nodes": [{"type": "script_bash"}]}], project_id=uuid4(), operation="save workflow"
        )
    assert dispatch.call_args.args[0].context["reason"] == "evaluation_unavailable"


async def test_step_types_are_evaluated_against_one_policy_resolution():
    """The check resolves policies and groups once, then evaluates only registered kinds."""
    db = AsyncMock()
    db.scalar.return_value = "payments"
    user = User(id=uuid4(), username="author")
    definitions = [
        {"triggers": [{"type": "zz_1"}], "nodes": [{"type": "wait"}, {"type": "yy_1"}]},
        {"triggers": [{"type": "manual_trigger"}, {"type": "zz_2"}], "nodes": [{"type": "script_bash"}]},
    ]
    with (
        patch(
            "syntara.workflows.node_permissions.resolve_effective_policies", AsyncMock(return_value=[])
        ) as resolve_policies,
        patch("syntara.workflows.node_permissions.resolve_user_groups", AsyncMock(return_value=[])) as resolve_groups,
        patch(
            "syntara.workflows.node_permissions.authorize_resolved", AsyncMock(return_value=_result(allowed=True))
        ) as authorize,
    ):
        await check_node_kind_write_permission(
            db, MagicMock(), user, definitions, project_id=uuid4(), operation="save workflow"
        )
    resolve_policies.assert_awaited_once()
    assert resolve_policies.call_args.kwargs["action_filter"] == "step_type:write"
    resolve_groups.assert_awaited_once()
    assert authorize.await_count == 3
    evaluated_kinds = [call.args[1].resource_labels["kind"] for call in authorize.await_args_list]
    assert sorted(evaluated_kinds) == ["manual_trigger", "script_bash", "wait"]


async def test_unknown_types_are_validation_findings_not_authorization_questions():
    """Unregistered type strings raise no denial and skip resolution entirely."""
    db = AsyncMock()
    db.scalar.return_value = "payments"
    user = User(id=uuid4(), username="author")
    definition = {"triggers": [{"type": "zz_1"}, {"type": "zz_2"}], "nodes": [{"type": "yy_1"}]}
    with (
        patch(
            "syntara.workflows.node_permissions.resolve_effective_policies", AsyncMock(return_value=[])
        ) as resolve_policies,
        patch("syntara.workflows.node_permissions.resolve_user_groups", AsyncMock(return_value=[])) as resolve_groups,
        patch("syntara.workflows.node_permissions.authorize_resolved", AsyncMock()) as authorize,
        patch("syntara.workflows.node_permissions.AuditEventDispatcher.dispatch") as dispatch,
    ):
        await check_node_kind_write_permission(
            db, MagicMock(), user, [definition], project_id=uuid4(), operation="save workflow"
        )
    resolve_policies.assert_not_awaited()
    resolve_groups.assert_not_awaited()
    db.scalar.assert_not_awaited()
    authorize.assert_not_awaited()
    dispatch.assert_not_called()
