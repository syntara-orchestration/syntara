"""HTTP registry assets and configured image references."""

from typing import Any, cast
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.dialects import postgresql

from syntara.execution_plane.registry import seeder
from syntara.execution_plane.registry.models import ExecutionPlanePlugin


def test_http_action_matches_container_identity(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RELATED_IMAGE_AO_HTTP", "registry.example/ao-http:test")
    manifest = seeder._load_manifest("http-request.yaml", "http-request")
    assert manifest["spec"]["integrationType"] == "syntara.http"
    assert any(seed[2] == "syntara.http-request.http-request" for seed in seeder._configured_seeds())


@pytest.mark.asyncio
async def test_http_dependency_assets_are_seeded_in_order_without_committing() -> None:
    session = AsyncMock()
    await seeder._seed_http_credentials(session)
    statements = [
        cast("Any", call.args[0]).compile(dialect=postgresql.dialect())  # type: ignore[no-untyped-call]
        for call in session.exec.await_args_list
    ]
    assert len(statements) == 3
    assert statements[0].params["integration_type_id"] == "syntara.http"
    assert statements[1].params["credential_recipe_id"] == "syntara.http.bearer"
    assert statements[1].params["integration_type_id"] == "syntara.http"
    assert statements[2].params["credential_recipe_id"] == "syntara.http.credential"
    assert statements[2].params["integration_type_id"] == "syntara.http"
    assert all("ON CONFLICT" in str(statement) for statement in statements)
    session.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("image_env_var", "http_image"),
    [
        (None, None),
        ("RELATED_IMAGE_AO_HTTP", "registry.example/ao-http@sha256:" + "a" * 64),
        ("RELATED_IMAGE_HTTP_REQUEST", "registry.example/ao-http@sha256:" + "b" * 64),
    ],
)
async def test_http_seeding_uses_configured_image(
    monkeypatch: pytest.MonkeyPatch,
    image_env_var: str | None,
    http_image: str | None,
) -> None:
    monkeypatch.delenv("RELATED_IMAGE_AO_HTTP", raising=False)
    monkeypatch.delenv("RELATED_IMAGE_HTTP_REQUEST", raising=False)
    if image_env_var is not None and http_image is not None:
        monkeypatch.setenv(image_env_var, http_image)
    session = AsyncMock()
    await seeder.seed_execution_plane_plugins(session)
    calls = session.exec.await_args_list
    assert len(calls) == (6 if http_image else 3)
    plugin_statement = cast("Any", calls[2].args[0])
    assert plugin_statement.table.name == ExecutionPlanePlugin.__tablename__
    statement = plugin_statement.compile(dialect=postgresql.dialect())  # type: ignore[no-untyped-call]
    if http_image:
        assert http_image in statement.params.values()
        assert "syntara.http-request.http-request" in statement.params.values()
    else:
        assert "syntara.http-request.http-request" not in statement.params.values()
    session.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_http_seeding_prefers_konflux_image_name(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RELATED_IMAGE_AO_HTTP", "registry.example/ao-http:canonical")
    monkeypatch.setenv("RELATED_IMAGE_HTTP_REQUEST", "registry.example/ao-http:legacy")
    session = AsyncMock()

    await seeder.seed_execution_plane_plugins(session)

    plugin_statement = cast("Any", session.exec.await_args_list[2].args[0])
    statement = plugin_statement.compile(dialect=postgresql.dialect())  # type: ignore[no-untyped-call]
    assert "registry.example/ao-http:canonical" in statement.params.values()
    assert "registry.example/ao-http:legacy" not in statement.params.values()
