"""Workload-scoped credential resolution command handling."""

from __future__ import annotations

from types import SimpleNamespace
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID, uuid4

import httpx
import pytest
from execution_plane_client.commands.credentials import CredentialResolveCluster, CredentialResolveWorkload
from execution_plane_client.commands.results import CredentialResolveWorkloadCommandResult
from execution_plane_client.errors import ProtocolConflict
from fastapi import FastAPI, Request, Response

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.authz.exceptions import AuthorizationDeniedError, authorization_denied_handler
from syntara.core.config.base import get_settings
from syntara.core.database.session import get_db
from syntara.core.lib.encryption import EncryptionError
from syntara.core.models.principal import service_principal_id
from syntara.credentials.audit.credential import (
    CredentialWorkloadRequestedEvent,
    CredentialWorkloadResolutionFailedEvent,
    CredentialWorkloadResolvedEvent,
)
from syntara.execution_plane import bridge
from syntara.execution_plane.commands import activity_resolution
from syntara.execution_plane.commands import credentials as command_credentials
from syntara.execution_plane.commands.activity_resolution import (
    CredentialResolution,
    CredentialRuntimeContextResolutionStrategy,
)
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import CommandResourceNotFoundError, CommandResourceStateError
from syntara.execution_plane.commands.loop_correlation import correlate_loop_activity
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.integrations.exceptions import IntegrationCredentialNotFoundError
from syntara.workflow_core.models import ConditionNodeParameters, NodeType
from syntara.workflows.models.execution import Execution
from syntara.workflows.models.workflow_definition import ConditionNode, HTTPRequestNode, WorkflowDefinition
from syntara.workflows.models.workflow_version import WorkflowVersion

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping

    from execution_plane_client.protocol import MessageEnvelope


@pytest.fixture
def callback(monkeypatch: pytest.MonkeyPatch) -> tuple[FastAPI, AsyncMock]:
    app = FastAPI()
    app.include_router(bridge.router)
    app.add_exception_handler(AuthorizationDeniedError, authorization_denied_handler)  # type: ignore[arg-type]
    app.state.authz_evaluator = MagicMock()
    authorize = AsyncMock()
    authorize.return_value.allowed = True
    monkeypatch.setattr(bridge, "authorize", authorize)
    session = AsyncMock()
    app.dependency_overrides[get_db] = lambda: session

    @app.middleware("http")
    async def certificate(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        request.state.is_cert_authenticated = False
        request.state.is_allowlisted_client_cert = True
        request.state.cert_cn = get_settings().ep_callback_service_cn
        return await call_next(request)

    return app, session


def workload_command(
    *,
    work_item_id: UUID | None = None,
    credential_ref: UUID | None = None,
    credential_recipe_id: str = "acme.echo.api-token",
    runtime_context: Mapping[str, object] | None = None,
) -> tuple[MessageEnvelope, CredentialResolveWorkload]:
    message = CredentialResolveWorkload(
        work_item_id=work_item_id or uuid4(),
        attempt_id="attempt",
        credential_ref=credential_ref or uuid4(),
        credential_recipe_id=credential_recipe_id,
        step_revision_id="step-revision",
        runtime_context=dict(runtime_context or {}),
    ).to_message(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        client_id="syntara-orchestration",
    )
    return message, CredentialResolveWorkload.model_validate(message.command.payload)


def resolution(
    *,
    terminal: bool = False,
    credential_ref: UUID | None = None,
) -> CredentialResolution:
    execution = Execution(
        id=uuid4(),
        workflow_id=uuid4(),
        workflow_version_id=uuid4(),
        project_id=uuid4(),
        temporal_workflow_id="workflow",
    )
    execution.workflow_version = WorkflowVersion(
        id=execution.workflow_version_id,
        workflow_id=execution.workflow_id,
        version=1,
        schema_version="2.1.0",
        workflow_definition={
            "schema_version": "2.1.0",
            "name": "workflow",
            "triggers": [{"id": "trigger", "type": "manual"}],
            "nodes": [
                {
                    "id": "script",
                    "type": "http_request",
                    "parameters": {
                        "method": "GET",
                        "url": "https://example.com",
                        "credential_bindings": [
                            {
                                "credential_recipe_id": "acme.echo.api-token",
                                "credential_ref": str(credential_ref or uuid4()),
                            }
                        ],
                    },
                }
            ],
            "edges": [],
        },
    )
    definition = WorkflowDefinition.model_validate(execution.workflow_version.workflow_definition)
    node = next(candidate for candidate in definition.nodes if candidate.id == "script")
    return CredentialResolution(
        execution=execution,
        node=node,
        temporal_activity_is_terminal=terminal,
    )


def _allow_plugin_recipe(monkeypatch: pytest.MonkeyPatch, recipe_id: str = "acme.echo.api-token") -> None:
    monkeypatch.setattr(
        command_credentials,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="plugin")),
    )
    monkeypatch.setattr(
        command_credentials,
        "execution_plane_plugin_credential_recipe_ids",
        AsyncMock(return_value=(recipe_id,)),
    )


class RecordingStrategy:
    """Record strategy invocations and return a deterministic resolution."""

    def __init__(self, result: CredentialResolution | None) -> None:
        """Store the resolution returned by :meth:`resolve`."""
        self.result = result
        self.calls: list[tuple[object, object, object]] = []

    async def resolve(
        self,
        context: object,
        work_item_id: object,
        runtime_context: object,
    ) -> CredentialResolution | None:
        self.calls.append((context, work_item_id, runtime_context))
        return self.result


def _runtime_context(value: Execution, temporal_activity_id: str) -> dict[str, str]:
    return {
        "execution_id": str(value.id),
        "temporal_activity_id": temporal_activity_id,
        "canvas_node_id": "script",
    }


def _execution_result(value: Execution | None) -> MagicMock:
    result = MagicMock()
    result.one_or_none.return_value = value
    return result


@pytest.fixture
def command_context() -> AOCommandContext:
    return AOCommandContext(session=AsyncMock(), temporal_service=None)


@pytest.mark.asyncio
async def test_workload_credential_command_resolves_bound_generic_node(
    callback: tuple[FastAPI, AsyncMock], monkeypatch: pytest.MonkeyPatch
) -> None:
    app, _ = callback
    expected = resolution()
    assert isinstance(expected.node, HTTPRequestNode)
    credential_ref = expected.node.parameters.credential_bindings[0].credential_ref
    message, payload = workload_command(
        credential_ref=credential_ref,
        runtime_context=_runtime_context(expected.execution, "script_iter_1"),
    )
    _allow_plugin_recipe(monkeypatch)
    resolved: dict[str, object] = {}

    async def resolve_document(
        _handler: object,
        _session: AsyncMock,
        credential_ref: object,
        project_id: object,
    ) -> dict[str, str]:
        resolved["credential_ref"] = credential_ref
        resolved["project_id"] = project_id
        return {"token": "resolved-token"}

    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    handler._resolution_strategy = RecordingStrategy(expected)
    monkeypatch.setattr(bridge.registry, "get", lambda _command_type, _revision: handler)
    monkeypatch.setattr(
        command_credentials.CredentialResolveWorkloadCommandHandler,
        "_resolve_credential_document",
        resolve_document,
    )
    dispatch = MagicMock()
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", dispatch)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 200, response.text
    assert response.json()["result"]["credential"] == {"token": "resolved-token"}
    assert resolved["credential_ref"] == payload.credential_ref
    assert resolved["project_id"] == expected.execution.project_id
    assert [type(call.args[0]) for call in dispatch.call_args_list] == [
        CredentialWorkloadRequestedEvent,
        CredentialWorkloadResolvedEvent,
    ]
    for event in (call.args[0] for call in dispatch.call_args_list):
        assert event.credential_id == payload.credential_ref
        assert event.work_item_id == payload.work_item_id
        assert event.message_id == message.message_id
        assert event.service_identity == message.source_id


@pytest.mark.asyncio
async def test_workload_credential_command_audits_refused_resolution(
    monkeypatch: pytest.MonkeyPatch,
    command_context: AOCommandContext,
) -> None:
    message, payload = workload_command()
    dispatch = MagicMock()
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", dispatch)
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    handler._resolution_strategy = RecordingStrategy(None)

    with pytest.raises(CommandResourceNotFoundError):
        await handler.handle(message, payload, command_context)

    assert [type(call.args[0]) for call in dispatch.call_args_list] == [
        CredentialWorkloadRequestedEvent,
        CredentialWorkloadResolutionFailedEvent,
    ]
    requested, failed = (call.args[0] for call in dispatch.call_args_list)
    assert requested.credential_id == payload.credential_ref
    assert requested.work_item_id == payload.work_item_id
    assert requested.message_id == message.message_id
    assert requested.service_identity == message.source_id
    assert failed.credential_id == payload.credential_ref
    assert failed.work_item_id == payload.work_item_id
    assert failed.message_id == message.message_id
    assert failed.service_identity == message.source_id
    assert failed.error_type == "CommandResourceNotFoundError"
    assert failed.reason == "CommandResourceNotFoundError"


@pytest.mark.asyncio
async def test_workload_credential_command_uses_workload_specific_permission(
    callback: tuple[FastAPI, AsyncMock], monkeypatch: pytest.MonkeyPatch
) -> None:
    app, _ = callback
    authorize = AsyncMock()
    authorize.return_value.allowed = True
    monkeypatch.setattr(bridge, "authorize", authorize)
    _allow_plugin_recipe(monkeypatch)
    expected = resolution()
    assert isinstance(expected.node, HTTPRequestNode)
    credential_ref = expected.node.parameters.credential_bindings[0].credential_ref
    message, _payload = workload_command(credential_ref=credential_ref)
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    handler._resolution_strategy = RecordingStrategy(expected)
    monkeypatch.setattr(bridge.registry, "get", lambda _command_type, _revision: handler)
    monkeypatch.setattr(
        command_credentials.CredentialResolveWorkloadCommandHandler,
        "_resolve_credential_document",
        AsyncMock(return_value={"token": "resolved-token"}),
    )
    monkeypatch.setattr(AuditEventDispatcher, "dispatch", MagicMock())

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 200, response.text
    assert authorize.await_count == 1
    await_args = authorize.await_args
    assert await_args is not None
    request_arg = await_args.args[2]
    assert request_arg.user_id == service_principal_id(get_settings().ep_callback_service_cn)
    assert request_arg.resource_type == "execution-plane-callback"
    assert request_arg.action == "resolve-credential-workload"


@pytest.mark.asyncio
async def test_workload_credential_command_rejects_service_principal_without_callback_role(
    callback: tuple[FastAPI, AsyncMock], monkeypatch: pytest.MonkeyPatch
) -> None:
    app, _ = callback
    authorize = AsyncMock()
    authorize.return_value.allowed = False
    monkeypatch.setattr(bridge, "authorize", authorize)
    message, _ = workload_command()

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 403


@pytest.mark.asyncio
async def test_workload_credential_command_rejects_missing_runtime_resolution(
    callback: tuple[FastAPI, AsyncMock],
) -> None:
    app, _ = callback
    message, _ = workload_command()
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    handler._resolution_strategy = RecordingStrategy(None)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 404


@pytest.mark.asyncio
async def test_workload_credential_command_rejects_terminal_temporal_activity(
    callback: tuple[FastAPI, AsyncMock], monkeypatch: pytest.MonkeyPatch
) -> None:
    app, _ = callback
    expected = resolution(terminal=True)
    message, _ = workload_command()
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    handler._resolution_strategy = RecordingStrategy(expected)
    monkeypatch.setattr(bridge.registry, "get", lambda _command_type, _revision: handler)
    _allow_plugin_recipe(monkeypatch)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 409


@pytest.mark.asyncio
async def test_workload_credential_command_rejects_unbound_node(
    callback: tuple[FastAPI, AsyncMock], monkeypatch: pytest.MonkeyPatch
) -> None:
    app, _ = callback
    expected = resolution()
    message, _ = workload_command(credential_ref=uuid4())
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    handler._resolution_strategy = RecordingStrategy(expected)
    monkeypatch.setattr(bridge.registry, "get", lambda _command_type, _revision: handler)
    _allow_plugin_recipe(monkeypatch)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 409


@pytest.mark.asyncio
async def test_credential_runtime_context_strategy_resolves_before_row_persistence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        activity_resolution,
        "execution_plane_supported_node_types",
        lambda: frozenset({NodeType.SCRIPT_PYTHON, NodeType.SCRIPT_BASH, NodeType.HTTP_REQUEST}),
    )
    expected = resolution()
    temporal_activity_id = "script_iter_1"
    session = AsyncMock()
    session.exec.return_value = _execution_result(expected.execution)
    temporal_service = SimpleNamespace(
        temporal_client=SimpleNamespace(
            get_workflow_handle=lambda _workflow_id: SimpleNamespace(
                fetch_history=AsyncMock(
                    return_value=SimpleNamespace(
                        events=[
                            SimpleNamespace(
                                event_id=1,
                                activity_task_scheduled_event_attributes=SimpleNamespace(
                                    activity_id=temporal_activity_id,
                                    activity_type=SimpleNamespace(name="execute_http_request_activity"),
                                ),
                                activity_task_started_event_attributes=None,
                                activity_task_completed_event_attributes=None,
                                activity_task_failed_event_attributes=None,
                                activity_task_timed_out_event_attributes=None,
                                activity_task_canceled_event_attributes=None,
                            )
                        ]
                    )
                )
            )
        )
    )

    result = await CredentialRuntimeContextResolutionStrategy().resolve(
        AOCommandContext(session, temporal_service),  # type: ignore[arg-type]
        execution_plane_work_item_id(expected.execution.id, temporal_activity_id),
        _runtime_context(expected.execution, temporal_activity_id),
    )

    assert result is not None
    assert result.execution is expected.execution
    assert result.node.id == expected.node.id
    assert isinstance(result.node, HTTPRequestNode)
    assert isinstance(expected.node, HTTPRequestNode)
    assert result.node.parameters.credential_bindings == expected.node.parameters.credential_bindings
    assert result.temporal_activity_is_terminal is False


@pytest.mark.asyncio
async def test_workload_credential_command_uses_injected_resolution_strategy() -> None:
    expected = resolution()
    strategy = RecordingStrategy(expected)
    assert isinstance(expected.node, HTTPRequestNode)
    credential_ref = expected.node.parameters.credential_bindings[0].credential_ref
    message, payload = workload_command(credential_ref=credential_ref)
    context = AOCommandContext(AsyncMock(), None)
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    handler._resolution_strategy = strategy
    handler._resolve_credential_document = AsyncMock(return_value={"token": "resolved-token"})  # type: ignore[method-assign]
    handler._recipe_is_plugin_reachable = AsyncMock(return_value=True)  # type: ignore[method-assign]

    handling = await handler.handle(message, payload, context)

    assert isinstance(handling.result, CredentialResolveWorkloadCommandResult)
    assert handling.result.credential == {"token": "resolved-token"}
    assert strategy.calls == [(context, payload.work_item_id, payload.runtime_context)]


def test_binding_match_rejects_nodes_without_credential_bindings() -> None:
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    node = ConditionNode(
        id="condition",
        type="condition",
        parameters=ConditionNodeParameters(condition="true"),
    )
    _message, payload = workload_command()

    assert handler._binding_matches(node, payload) is False


@pytest.fixture(autouse=True)
def _credentials_are_not_infrastructure(monkeypatch: pytest.MonkeyPatch) -> None:
    """Default the infrastructure-credential guard to "not reserved" so tests opt in to it."""

    async def is_infrastructure_credential(_session: object, _credential_ref: object) -> bool:
        return False

    monkeypatch.setattr(command_credentials, "is_infrastructure_credential", is_infrastructure_credential)


@pytest.mark.asyncio
async def test_credential_document_resolver_returns_the_full_document(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    session = AsyncMock()
    credential_ref = uuid4()
    project_id = uuid4()
    credential = SimpleNamespace(project_id=project_id, enabled=True, secret_id=uuid4())
    credential_type = SimpleNamespace(injectors={"extra_vars": {"token": "{{token}}", "username": "service-account"}})
    secret_service = SimpleNamespace(retrieve_secret=AsyncMock(return_value={"token": "resolved-token"}))

    async def fetch_credential_with_type(
        _session: AsyncMock,
        _credential_ref: object,
    ) -> tuple[SimpleNamespace, SimpleNamespace]:
        return credential, credential_type

    monkeypatch.setattr(command_credentials, "fetch_credential_with_type", fetch_credential_with_type)
    monkeypatch.setattr(command_credentials, "create_secret_service", lambda _session: secret_service)

    document = await handler._resolve_credential_document(session, credential_ref, project_id)

    assert document == {"token": "resolved-token", "username": "service-account"}


@pytest.mark.asyncio
async def test_credential_document_resolver_omits_unsupplied_fields(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    session = AsyncMock()
    credential_ref = uuid4()
    project_id = uuid4()
    credential = SimpleNamespace(project_id=project_id, enabled=True, secret_id=uuid4())
    credential_type = SimpleNamespace(
        injectors={
            "extra_vars": {
                "auth_type": "aap",
                "aap_username": "{{username}}",
                "aap_password": "{{password}}",
                "aap_oauth_token": "{{oauth_token}}",
            }
        }
    )
    secret_service = SimpleNamespace(
        retrieve_secret=AsyncMock(return_value={"username": "service-account", "password": "resolved-password"})
    )

    async def fetch_credential_with_type(
        _session: AsyncMock,
        _credential_ref: object,
    ) -> tuple[SimpleNamespace, SimpleNamespace]:
        return credential, credential_type

    monkeypatch.setattr(command_credentials, "fetch_credential_with_type", fetch_credential_with_type)
    monkeypatch.setattr(command_credentials, "create_secret_service", lambda _session: secret_service)

    document = await handler._resolve_credential_document(session, credential_ref, project_id)

    assert document == {
        "auth_type": "aap",
        "aap_username": "service-account",
        "aap_password": "resolved-password",
    }


@pytest.mark.asyncio
async def test_credential_document_resolver_rejects_missing_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    session = AsyncMock()
    credential_ref = uuid4()
    project_id = uuid4()

    async def fetch_credential_with_type(
        _session: AsyncMock,
        _credential_ref: object,
    ) -> tuple[SimpleNamespace, SimpleNamespace]:
        raise IntegrationCredentialNotFoundError(credential_ref)

    monkeypatch.setattr(command_credentials, "fetch_credential_with_type", fetch_credential_with_type)

    with pytest.raises(CommandResourceStateError):
        await handler._resolve_credential_document(session, credential_ref, project_id)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["project-mismatch", "disabled"])
async def test_credential_document_resolver_rejects_out_of_scope_or_disabled_credentials(
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    session = AsyncMock()
    credential_ref = uuid4()
    project_id = uuid4()
    credential_project_id = project_id if case == "disabled" else uuid4()
    credential = SimpleNamespace(
        project_id=credential_project_id,
        enabled=case != "disabled",
        secret_id=uuid4(),
    )
    credential_type = SimpleNamespace(injectors={})

    async def fetch_credential_with_type(
        _session: AsyncMock,
        _credential_ref: object,
    ) -> tuple[SimpleNamespace, SimpleNamespace]:
        return credential, credential_type

    monkeypatch.setattr(command_credentials, "fetch_credential_with_type", fetch_credential_with_type)

    with pytest.raises(CommandResourceStateError):
        await handler._resolve_credential_document(session, credential_ref, project_id)


@pytest.mark.asyncio
async def test_credential_document_resolver_rejects_infrastructure_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    session = AsyncMock()
    credential_ref = uuid4()
    project_id = uuid4()
    credential = SimpleNamespace(project_id=project_id, enabled=True, secret_id=uuid4())
    credential_type = SimpleNamespace(injectors={"extra_vars": {"bearer_token": "{{token}}"}})
    secret_service = SimpleNamespace(retrieve_secret=AsyncMock(return_value={"token": "dispatcher-token"}))

    async def fetch_credential_with_type(
        _session: AsyncMock,
        _credential_ref: object,
    ) -> tuple[SimpleNamespace, SimpleNamespace]:
        return credential, credential_type

    async def is_infrastructure_credential(_session: AsyncMock, reference: object) -> bool:
        return reference == credential_ref

    monkeypatch.setattr(command_credentials, "fetch_credential_with_type", fetch_credential_with_type)
    monkeypatch.setattr(command_credentials, "is_infrastructure_credential", is_infrastructure_credential)
    monkeypatch.setattr(command_credentials, "create_secret_service", lambda _session: secret_service)

    with pytest.raises(CommandResourceStateError):
        await handler._resolve_credential_document(session, credential_ref, project_id)

    secret_service.retrieve_secret.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [EncryptionError("decryption failed"), KeyError("secret")])
async def test_credential_document_resolver_rejects_unavailable_secrets(
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
) -> None:
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    session = AsyncMock()
    credential_ref = uuid4()
    project_id = uuid4()
    credential = SimpleNamespace(project_id=project_id, enabled=True, secret_id=uuid4())
    credential_type = SimpleNamespace(injectors={})
    secret_service = SimpleNamespace(retrieve_secret=AsyncMock(side_effect=error))

    async def fetch_credential_with_type(
        _session: AsyncMock,
        _credential_ref: object,
    ) -> tuple[SimpleNamespace, SimpleNamespace]:
        return credential, credential_type

    monkeypatch.setattr(command_credentials, "fetch_credential_with_type", fetch_credential_with_type)
    monkeypatch.setattr(command_credentials, "create_secret_service", lambda _session: secret_service)

    with pytest.raises(CommandResourceStateError):
        await handler._resolve_credential_document(session, credential_ref, project_id)


@pytest.mark.asyncio
async def test_credential_document_resolver_rejects_empty_documents(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    session = AsyncMock()
    credential_ref = uuid4()
    project_id = uuid4()
    credential = SimpleNamespace(project_id=project_id, enabled=True, secret_id=uuid4())
    credential_type = SimpleNamespace(injectors={"extra_vars": {}})
    secret_service = SimpleNamespace(retrieve_secret=AsyncMock(return_value={}))

    async def fetch_credential_with_type(
        _session: AsyncMock,
        _credential_ref: object,
    ) -> tuple[SimpleNamespace, SimpleNamespace]:
        return credential, credential_type

    monkeypatch.setattr(command_credentials, "fetch_credential_with_type", fetch_credential_with_type)
    monkeypatch.setattr(command_credentials, "create_secret_service", lambda _session: secret_service)

    with pytest.raises(CommandResourceStateError):
        await handler._resolve_credential_document(session, credential_ref, project_id)


@pytest.mark.asyncio
async def test_workload_credential_command_handler_rejects_unexpected_payload(
    command_context: AOCommandContext,
) -> None:
    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    message, _payload = workload_command()
    payload = CredentialResolveCluster(resource_id=uuid4(), credential_ref=uuid4())

    with pytest.raises(ProtocolConflict):
        await handler.handle(message, payload, command_context)


@pytest.mark.asyncio
async def test_workload_credential_command_requires_explicit_work_item(callback) -> None:
    app, _session = callback
    message, _payload = workload_command()
    body = message.model_dump(mode="json")
    del body["command"]["payload"]["work_item_id"]
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=body)
    assert response.status_code == 422


def _aap_resolution(credential_id: UUID | None) -> CredentialResolution:
    """Build a resolution whose AAP workflow node carries a legacy credential_id."""
    execution = Execution(
        id=uuid4(),
        workflow_id=uuid4(),
        workflow_version_id=uuid4(),
        project_id=uuid4(),
        temporal_workflow_id="workflow",
    )
    execution.workflow_version = WorkflowVersion(
        id=execution.workflow_version_id,
        workflow_id=execution.workflow_id,
        version=1,
        schema_version="2.1.0",
        workflow_definition={
            "schema_version": "2.1.0",
            "name": "workflow",
            "triggers": [{"id": "trigger", "type": "manual"}],
            "nodes": [
                {
                    "id": "aap_node",
                    "type": "aap_workflow_job_template",
                    "parameters": {
                        **({"credential_id": str(credential_id)} if credential_id is not None else {}),
                        "workflow_job_template_id": 21,
                        "organization_name": "org",
                    },
                }
            ],
            "edges": [],
        },
    )
    definition = WorkflowDefinition.model_validate(execution.workflow_version.workflow_definition)
    node = next(candidate for candidate in definition.nodes if candidate.id == "aap_node")
    return CredentialResolution(execution=execution, node=node, temporal_activity_is_terminal=False)


@pytest.mark.asyncio
async def test_workload_credential_command_resolves_legacy_credential_id(
    callback: tuple[FastAPI, AsyncMock], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A node configured with credential_id resolves through the plugin's single recipe."""
    app, _ = callback
    message, payload = workload_command(credential_recipe_id="syntara.aap.auth")
    expected = _aap_resolution(payload.credential_ref)
    resolved: dict[str, object] = {}

    async def resolve_document(
        _handler: object,
        _session: AsyncMock,
        credential_ref: object,
        _project_id: object,
    ) -> dict[str, str]:
        resolved["credential_ref"] = credential_ref
        return {"token": "resolved-token"}

    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    handler._resolution_strategy = RecordingStrategy(expected)
    monkeypatch.setattr(bridge.registry, "get", lambda _command_type, _revision: handler)
    monkeypatch.setattr(
        command_credentials.CredentialResolveWorkloadCommandHandler, "_resolve_credential_document", resolve_document
    )
    monkeypatch.setattr(
        command_credentials,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow")),
    )
    monkeypatch.setattr(
        command_credentials,
        "execution_plane_plugin_credential_recipe_ids",
        AsyncMock(return_value=("syntara.aap.auth",)),
    )

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 200, response.text
    assert resolved["credential_ref"] == payload.credential_ref


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("legacy_ref", "recipes"),
    [
        (uuid4(), ("syntara.aap.auth",)),  # credential_id points at another credential
        (None, ("syntara.aap.auth",)),  # node has no legacy credential_id
        (None, ("recipe.a", "recipe.b")),  # plugin has multiple recipes (no unambiguous legacy mapping)
    ],
)
async def test_workload_credential_command_rejects_unresolvable_legacy_references(
    callback: tuple[FastAPI, AsyncMock],
    monkeypatch: pytest.MonkeyPatch,
    legacy_ref: UUID | None,
    recipes: tuple[str, ...],
) -> None:
    app, _ = callback
    message, _payload = workload_command(credential_recipe_id="syntara.aap.auth")
    expected = _aap_resolution(legacy_ref)

    handler = command_credentials.CredentialResolveWorkloadCommandHandler()
    handler._resolution_strategy = RecordingStrategy(expected)
    monkeypatch.setattr(bridge.registry, "get", lambda _command_type, _revision: handler)
    monkeypatch.setattr(
        command_credentials,
        "get_execution_plane_plugin_by_node_type",
        AsyncMock(return_value=SimpleNamespace(name="aap-workflow")),
    )
    monkeypatch.setattr(
        command_credentials,
        "execution_plane_plugin_credential_recipe_ids",
        AsyncMock(return_value=recipes),
    )

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ao") as client:
        response = await client.post("/api/execution_plane/v1/commands", json=message.model_dump(mode="json"))

    assert response.status_code == 409


@pytest.mark.asyncio
async def test_loop_correlation_escapes_like_wildcards_in_node_ids() -> None:
    """Underscores in node IDs must not act as SQL LIKE wildcards.

    Node IDs allow ``_``; unescaped, a prefix lookup for ``deploy_a`` also
    matches another node's ``deployXa#iter-N`` rows and can misdirect
    completion or credential handling to the wrong node.
    """
    session = AsyncMock()
    rows = MagicMock()
    rows.all.return_value = []
    session.exec.return_value = rows
    execution_id = uuid4()
    temporal_activity_id = "deploy_a_iter_1"
    work_item_id = execution_plane_work_item_id(execution_id, temporal_activity_id)

    loaded = await correlate_loop_activity(
        session,
        work_item_id,
        {"execution_id": str(execution_id), "temporal_activity_id": temporal_activity_id},
    )

    assert loaded is None
    statement = session.exec.await_args.args[0]
    rendered = str(statement)
    params = statement.compile(compile_kwargs={"literal_binds": False}).params
    assert "ESCAPE" in rendered
    assert "%" in rendered
    # The underscore is escaped with the escape character and the unescaped
    # prefix never appears; a bare "deploy_a#iter-" prefix would also match
    # "deployXa#iter-N" rows.
    assert "deploy/_a#iter-" in params.values()
    assert "deploy_a#iter-" not in params.values()
