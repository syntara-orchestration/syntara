"""HTTP registry assets and configured image references."""

from typing import Any, cast
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.dialects import postgresql

from syntara.execution_plane.registry import seeder
from syntara.execution_plane.registry.models import ExecutionPlanePlugin


def test_http_action_matches_container_identity(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RELATED_IMAGE_HTTP_REQUEST", "registry.example/http:test")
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
@pytest.mark.parametrize("http_image", [None, "registry.example/http@sha256:" + "a" * 64])
async def test_http_seeding_is_opt_in(monkeypatch: pytest.MonkeyPatch, http_image: str | None) -> None:
    if http_image is None:
        monkeypatch.delenv("RELATED_IMAGE_HTTP_REQUEST", raising=False)
    else:
        monkeypatch.setenv("RELATED_IMAGE_HTTP_REQUEST", http_image)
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
