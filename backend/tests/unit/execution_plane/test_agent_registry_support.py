"""Unit tests for the seeded AO Task Agent Action and callback registry."""

from __future__ import annotations

from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast
from unittest.mock import AsyncMock

import pytest
from execution_plane_client.errors import UnsupportedCommand

from syntara.execution_plane.commands import registry as command_registry
from syntara.execution_plane.registry import repository, seeder

if TYPE_CHECKING:
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.execution_plane.registry.models import ExecutionPlanePlugin


def test_plugin_revision_match_requires_exact_identity_and_revision() -> None:
    plugin = cast(
        "ExecutionPlanePlugin",
        SimpleNamespace(
            step_identity="syntara.ao-task-agent.ao-task-agent",
            resolved_execution={
                "bindings": [
                    {
                        "step_identity": "syntara.ao-task-agent.ao-task-agent",
                        "step_revision_id": "sha256:revision-1",
                    }
                ]
            },
        ),
    )
    assert repository.execution_plane_plugin_supports_revision(plugin, "sha256:revision-1")
    assert not repository.execution_plane_plugin_supports_revision(plugin, "sha256:revision-2")
    plugin.resolved_execution = {"bindings": [{"step_identity": "other", "step_revision_id": "sha256:revision-1"}]}
    assert not repository.execution_plane_plugin_supports_revision(plugin, "sha256:revision-1")
    plugin.resolved_execution = {"bindings": "invalid"}
    assert not repository.execution_plane_plugin_supports_revision(plugin, "sha256:revision-1")
    plugin.resolved_execution = None
    assert not repository.execution_plane_plugin_supports_revision(plugin, "sha256:revision-1")


def test_http_action_reaches_one_project_recipe_and_prefers_explicit_image(monkeypatch: pytest.MonkeyPatch) -> None:
    action = seeder._load_manifest("http-request.yaml", "http-request")
    integration = seeder._load_manifest("http-credential-type.yaml", "http", "IntegrationType")
    recipe = seeder._load_manifest("http-credential.yaml", "http-credential", "CredentialRecipe")
    assert action["spec"]["integrationType"] == integration["spec"]["id"]
    assert integration["spec"]["credentialTypes"] == [recipe["spec"]["id"]] == ["syntara.http.credential"]
    monkeypatch.setenv("RELATED_IMAGE_HTTP_REQUEST", "operator-image")
    monkeypatch.setenv("RELATED_IMAGE_AO_HTTP", "override-image")
    assert seeder._resolve_image_reference("http-request", "RELATED_IMAGE_HTTP_REQUEST", "default") == "override-image"


def test_aap_job_manifest_uses_seeded_integration_and_secrets() -> None:
    action = seeder._load_manifest("aap-job.yaml", "aap-job")
    integration = seeder._load_manifest("integration-aap.yaml", "aap", "IntegrationType")
    recipe = seeder._load_manifest("credential-aap.yaml", "aap-credential", "CredentialRecipe")

    assert action["spec"]["integrationType"] == integration["spec"]["id"]
    assert recipe["spec"]["id"] == "syntara.aap.auth"
    assert integration["spec"]["credentialTypes"] == [recipe["spec"]["id"]]
    assert set(recipe["spec"]["secretFields"]) == {"token", "password", "aap_password", "aap_oauth_token"}


def test_resolved_execution_manifest_is_optional_and_identity_checked(monkeypatch: pytest.MonkeyPatch) -> None:
    expected = "syntara.ao-task-agent.ao-task-agent"
    assert seeder._load_resolved_execution(None, expected) is None
    binding = seeder._load_resolved_execution("ao-task-agent-resolved-execution.json", expected)
    assert binding is not None
    assert binding["bindings"][0]["step_identity"] == expected
    action = seeder._load_manifest("ao-task-agent.yaml", "ao-task-agent")
    resolved = binding["bindings"][0]
    assert resolved["entry_point"] == action["spec"]["runtime"]["entryPoint"]
    assert resolved["step_revision_id"] == ("sha256:d9044959bad84cd0b34504e8ba9d008353a8f9897b9011f31924bc976a283f27")
    assert resolved["schema_digests"] == {
        "error": "sha256:54e5431ce455b8c4ec940d12700ed1be5be44d3cdd576f093f0ba301d5dbf423",
        "input": "sha256:fa2e25bc65eccbba161de3cb07c2226afc684c83132fbd8f57ba4d8d52e77b17",
        "output": "sha256:fed2ace7f9e7f76894bfa70fd845ae8e19917aaf89f7232084b614fd935e67ff",
    }
    with pytest.raises(ValueError, match="wrong Action identity"):
        seeder._load_resolved_execution("ao-task-agent-resolved-execution.json", "other.action")

    class InvalidResource:
        def joinpath(self, _filename: str) -> InvalidResource:
            return self

        def read_text(self, *, encoding: str) -> str:
            assert encoding == "utf-8"
            return "[]"

    monkeypatch.setattr(seeder, "files", lambda _package: InvalidResource())
    with pytest.raises(TypeError, match="must be a JSON object"):
        seeder._load_resolved_execution("invalid.json", expected)


def test_image_resolution_uses_agent_setting_and_script_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    configured = "registry.example/ao-task-agent@sha256:" + "a" * 64
    monkeypatch.setattr(seeder, "get_settings", lambda: SimpleNamespace(agent_runtime_image=configured))
    monkeypatch.setenv("RELATED_IMAGE_SCRIPT_PYTHON", "registry.example/python:custom")
    assert seeder._resolve_image_reference("ao-task-agent", None, "unused") == configured
    assert seeder._resolve_image_reference("script-python", "RELATED_IMAGE_SCRIPT_PYTHON", "default") == (
        "registry.example/python:custom"
    )
    monkeypatch.delenv("RELATED_IMAGE_SCRIPT_PYTHON")
    assert seeder._resolve_image_reference("script-python", "RELATED_IMAGE_SCRIPT_PYTHON", "default") == "default"
    assert seeder._resolve_image_reference("script-bash", None, "bash-default") == "bash-default"


@pytest.mark.asyncio
async def test_plugin_seeder_persists_action_images_and_resolved_execution(monkeypatch: pytest.MonkeyPatch) -> None:
    class Statement:
        def __init__(self) -> None:
            self.excluded = SimpleNamespace(
                integration_type_id="excluded-integration-type-id",
                credential_recipe_id="excluded-credential-recipe-id",
                step_identity="excluded-step-identity",
                node_type="excluded-node-type",
                manifest="excluded-manifest",
                resolved_execution="excluded-resolved-execution",
                image_reference="excluded-image-reference",
                updated_at="excluded-updated-at",
            )
            self.rows: object = None
            self.upsert: dict[str, Any] = {}

        def values(self, rows: object) -> Statement:
            self.rows = rows
            return self

        def on_conflict_do_update(self, *, index_elements: object, set_: object) -> Statement:
            self.upsert = {"index_elements": index_elements, "set_": set_}
            return self

    statements: list[Statement] = []

    def fake_insert(_model: object) -> Statement:
        statement = Statement()
        statements.append(statement)
        return statement

    monkeypatch.setattr(seeder, "insert", fake_insert)
    monkeypatch.setattr(
        seeder,
        "get_settings",
        lambda: SimpleNamespace(agent_runtime_image="registry.example/agent@sha256:" + "a" * 64),
    )
    monkeypatch.setenv("RELATED_IMAGE_SCRIPT_PYTHON", "registry.example/python@sha256:" + "b" * 64)
    monkeypatch.delenv("RELATED_IMAGE_AO_HTTP", raising=False)
    monkeypatch.setenv("RELATED_IMAGE_HTTP_REQUEST", "registry.example/http:fixture")
    session = SimpleNamespace(exec=AsyncMock(), commit=AsyncMock())

    await seeder.seed_execution_plane_plugins(cast("AsyncSession", session))

    # The seeder upserts integration types, credential recipes, then plugin Actions.
    assert len(statements) == 3
    integration_statement, recipe_statement, plugin_statement = statements
    assert isinstance(integration_statement.rows, list)
    assert isinstance(recipe_statement.rows, list)
    assert isinstance(plugin_statement.rows, list)
    assert [row["integration_type_id"] for row in integration_statement.rows] == ["syntara.aap", "syntara.http"]
    assert [row["credential_recipe_id"] for row in recipe_statement.rows] == [
        "syntara.aap.auth",
        "syntara.http.credential",
    ]

    assert {row["name"] for row in plugin_statement.rows} == {
        "http-request",
        "script-python",
        "script-bash",
        "ao-task-agent",
        "aap-wf",
        "aap-job",
    }
    by_name = {row["name"]: row for row in plugin_statement.rows}
    assert by_name["script-python"]["image_reference"] == "registry.example/python@sha256:" + "b" * 64
    assert by_name["http-request"]["image_reference"] == "registry.example/http:fixture"
    assert by_name["script-bash"]["resolved_execution"] is None
    assert by_name["ao-task-agent"]["image_reference"] == "registry.example/agent@sha256:" + "a" * 64
    assert by_name["ao-task-agent"]["resolved_execution"]["bindings"][0]["step_identity"] == (
        "syntara.ao-task-agent.ao-task-agent"
    )
    assert by_name["aap-wf"]["resolved_execution"] is None
    assert by_name["aap-job"]["image_reference"] == "quay.io/aap/ansible-automation-platform/ao-aap-job-rhel9:devel"
    assert plugin_statement.upsert["set_"]["resolved_execution"] == "excluded-resolved-execution"
    assert [call.args[0] for call in session.exec.await_args_list] == statements
    session.commit.assert_awaited_once()


def test_registry_fails_when_callback_command_is_unsupported(monkeypatch: pytest.MonkeyPatch) -> None:
    module: Any = command_registry
    original_catalog = module.CommandCatalog

    class CatalogWithoutAgentOperation:
        def __init__(self) -> None:
            self._catalog = original_catalog()

        def definition(self, name: str, revision: int) -> object:
            if name == "agent.operation":
                raise UnsupportedCommand(name)
            return self._catalog.definition(name, revision)

    monkeypatch.setattr(module, "CommandCatalog", CatalogWithoutAgentOperation)
    with pytest.raises(RuntimeError, match=r"does not support agent\.operation"):
        command_registry.build_ao_registry()
