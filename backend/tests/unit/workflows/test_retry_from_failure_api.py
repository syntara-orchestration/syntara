"""Reproduce default retry rejection when a moot branch accompanies a useful failure."""

from collections.abc import Generator
from contextlib import contextmanager
from typing import NamedTuple
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.auth import get_current_user
from syntara.core.config.base import get_settings
from syntara.core.database.session import get_db
from syntara.core.models import User
from syntara.core.models.principal import Principal, PrincipalType
from syntara.core.router_discovery import discover_and_register_routers
from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import TemporalExecutionService
from syntara.workflows.executions_router import _exec_perm_run, get_temporal_execution_service
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution, ExecutionStatus
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion
from tests.fixtures.settings import FakeSettingsCache


class RetryApiCase(NamedTuple):
    """Real API client and the external dependencies observed by the reproducer."""

    client: AsyncClient
    source: Execution
    session: Mock
    temporal: Mock
    dispatch: Mock


@contextmanager
def retry_api_case(join_type: str = "converge") -> Generator[RetryApiCase]:
    """Supply persisted source rows to the real app without starting infrastructure."""
    from syntara.api.main import app

    user = User(username="retry-user", email="retry@example.com")
    workflow = Workflow(name="completed-join-retry", project_id=uuid4(), created_by=user.id)
    definition = {
        "schema_version": "2.0.0",
        "name": workflow.name,
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": node,
                "type": "http_request",
                "parameters": {"method": "GET", "url": f"https://example.com/status/{code}"},
            }
            for node, code in [("p", 404), ("q", 200), ("z", 404)]
        ]
        + [
            {
                "id": "join",
                "type": join_type,
                "parameters": {"strategy": "any", "n_required": 1}
                if join_type == "converge"
                else {"code": "echo done"},
            },
        ],
        "edges": [
            {"from": start, "to": end}
            for start, end in [("trigger", "p"), ("trigger", "q"), ("p", "join"), ("q", "join"), ("join", "z")]
        ],
    }
    version = WorkflowVersion(
        workflow_id=workflow.id, version=1, schema_version="2.0.0", workflow_definition=definition
    )
    source = Execution(
        workflow_id=workflow.id,
        workflow_version_id=version.id,
        project_id=workflow.project_id,
        status=ExecutionStatus.FAILED,
        temporal_workflow_id="source-run",
        trigger_node_id="trigger",
        input_data={"key": "original input"},
        created_by=user.id,
    )
    activities = [
        ActivityExecution(
            execution_id=source.id,
            activity_name=node,
            temporal_activity_id=node,
            node_type={"trigger": NodeType.MANUAL_TRIGGER, "join": NodeType(join_type)}.get(
                node, NodeType.HTTP_REQUEST
            ),
            status=activity_status,
            output_data=output,
        )
        for node, activity_status, output in [
            ("trigger", ActivityStatus.COMPLETED, {}),
            ("p", ActivityStatus.FAILED, None),
            ("q", ActivityStatus.COMPLETED, {"status_code": 200}),
            ("join", ActivityStatus.COMPLETED, {"result": "ok"}),
            ("z", ActivityStatus.FAILED, None),
        ]
    ]
    session = Mock(spec=AsyncSession)

    def query_result(statement) -> Mock | list[tuple[object, ...]]:
        entity = statement.column_descriptions[0]["entity"]
        result = Mock()
        if entity is ActivityExecution:
            if statement.column_descriptions[0]["name"] == "node_type":
                result.all.return_value = [NodeType.HTTP_REQUEST]
            else:
                status = statement.compile().params["status_1"]
                result.all.return_value = [row for row in activities if row.status == status]
        elif entity is Principal:
            return [(user.id, PrincipalType.USER, user.username, user.first_name, user.last_name, None)]
        else:
            value = {Execution: source, Workflow: workflow, WorkflowVersion: version, User: user}[entity]
            result.one_or_none.return_value = value
            result.first.return_value = value
        return result

    session.exec = AsyncMock(side_effect=query_result)
    temporal = Mock(spec=TemporalExecutionService)

    async def start_workflow(**kwargs: object) -> Mock:
        return Mock(
            execution_id=kwargs["execution_id"],
            temporal_workflow_id=f"retry-{kwargs['execution_id']}",
            temporal_run_id="retry-run",
        )

    temporal.start_workflow = AsyncMock(side_effect=start_workflow)
    old_routes = list(app.router.routes)
    old_stack = app.middleware_stack
    old_overrides = app.dependency_overrides.copy()
    try:
        discover_and_register_routers(app=app, prefix="/api/v1", enable_validation=False)
        app.middleware_stack = None
        app.dependency_overrides[get_db] = lambda: session
        app.dependency_overrides[get_current_user] = lambda: user
        app.dependency_overrides[_exec_perm_run] = lambda: None
        app.dependency_overrides[get_temporal_execution_service] = lambda: temporal
        with (
            patch("syntara.settings.cache.settings_cache._runtime_settings", FakeSettingsCache()),
            patch.object(get_settings(), "max_concurrent_workflows", 0),
            patch.object(AuditEventDispatcher, "dispatch") as dispatch,
        ):
            client = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
            yield RetryApiCase(client, source, session, temporal, dispatch)
    finally:
        app.router.routes[:] = old_routes
        app.middleware_stack = old_stack
        app.dependency_overrides.clear()
        app.dependency_overrides.update(old_overrides)


@pytest.fixture
def retry_api() -> Generator[RetryApiCase]:
    """The reported failed run with a completed any-converge."""
    with retry_api_case() as case:
        yield case


@pytest.mark.parametrize("selection", [[], ["z"]], ids=["default", "explicit-z"])
async def test_retry_preview_excludes_moot_branch(retry_api: RetryApiCase, selection: list[str]) -> None:
    """Default scope must produce the same useful retry plan as selecting z."""
    client, source, session, temporal, dispatch = retry_api
    source_before = source.model_dump()
    async with client:
        response = await client.get(
            f"/api/v1/executions/{source.id}/retry_from_failure_preview",
            params=[("retry_point_ids", point) for point in selection],
        )

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/json"
    data = response.json()
    assert data["sanitized_node_ids"] == []
    assert data["auto_included_node_ids"] == []
    assert data["sanitized_replacements"] == {}
    assert source.model_dump() == source_before
    session.add.assert_not_called()
    session.commit.assert_not_awaited()
    temporal.start_workflow.assert_not_awaited()
    assert [type(call.args[0]).__name__ for call in dispatch.call_args_list] == ["HTTPRequestEvent"]
    assert data == {
        "eligible": True,
        "reason": None,
        "eligible_point_ids": ["z"],
        "sanitized_node_ids": [],
        "auto_included_node_ids": [],
        "sanitized_replacements": {},
        "step_count_by_eligible_point": {"z": 1},
        "total_step_count": 1,
        "retained_result_count": 3,
    }


@pytest.mark.parametrize("selection", [None, [], ["z"]], ids=["omitted-default", "empty-default", "explicit-z"])
async def test_retry_submission_excludes_moot_branch(retry_api: RetryApiCase, selection: list[str] | None) -> None:
    """Submission independently filters the default set, without a prior preview."""
    client, source, session, temporal, _dispatch = retry_api
    source_before = source.model_dump()
    async with client:
        response = await client.post(
            f"/api/v1/executions/{source.id}/retry_from_failure",
            json={"retry_point_ids": selection} if selection is not None else {},
        )

    assert source.model_dump() == source_before
    assert response.status_code == 201, response.text
    assert response.headers["content-type"] == "application/json"
    data = response.json()
    assert data["status"] == "pending"
    assert data["execution_metadata"] == {"eligible_point_ids": ["z"]}
    assert data["retried_from_execution_id"] == str(source.id)
    assert data["workflow_version_id"] == str(source.workflow_version_id)
    assert data["workflow_id"] == str(source.workflow_id)
    assert data["project_id"] == str(source.project_id)
    assert data["input_data"] == source.input_data
    assert data["trigger_node_id"] == source.trigger_node_id
    assert data["created_by"]["id"] == str(source.created_by)
    session.add.assert_called_once()
    session.commit.assert_awaited_once()
    created = session.add.call_args.args[0]
    assert str(created.id) == data["id"]
    assert created.execution_metadata == {"eligible_point_ids": ["z"]}
    temporal.start_workflow.assert_awaited_once()
    request = temporal.start_workflow.call_args.kwargs
    assert request["execution_id"] == data["id"]
    assert request["workflow_metadata"]["retry"]["eligible_point_ids"] == ["z"]


async def test_default_retry_with_plain_join_keeps_both_failed_points() -> None:
    """A completed ordinary node in the same graph position must not moot p."""
    with retry_api_case("script_bash") as case:
        async with case.client:
            preview = await case.client.get(f"/api/v1/executions/{case.source.id}/retry_from_failure_preview")
            response = await case.client.post(
                f"/api/v1/executions/{case.source.id}/retry_from_failure",
                json={"retry_point_ids": []},
            )

    assert preview.status_code == 200
    data = preview.json()
    assert data["eligible"] is True
    assert data["eligible_point_ids"] == ["p", "z"]
    assert data["step_count_by_eligible_point"] == {"p": 3, "z": 1}
    assert data["total_step_count"] == 3
    assert data["retained_result_count"] == 2
    assert response.status_code == 201, response.text
    assert response.json()["execution_metadata"] == {"eligible_point_ids": ["p", "z"]}


async def test_explicit_moot_branch_remains_rejected(retry_api: RetryApiCase) -> None:
    """Default filtering must not silently change an explicit request for p."""
    client, source, session, temporal, _dispatch = retry_api
    source_before = source.model_dump()
    async with client:
        preview = await client.get(
            f"/api/v1/executions/{source.id}/retry_from_failure_preview", params={"retry_point_ids": "p"}
        )
        response = await client.post(
            f"/api/v1/executions/{source.id}/retry_from_failure", json={"retry_point_ids": ["p"]}
        )

    assert preview.status_code == 200
    assert preview.json()["eligible"] is False
    assert "converge join already completed" in preview.json()["reason"]
    assert response.status_code == 409
    assert "EXECUTION_NOT_RETRYABLE_FROM_FAILURE" in response.text
    assert source.model_dump() == source_before
    session.add.assert_not_called()
    session.commit.assert_not_awaited()
    temporal.start_workflow.assert_not_awaited()
