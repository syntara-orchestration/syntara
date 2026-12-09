"""Exercise script Action reseeding against PostgreSQL."""

import pytest
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.execution_plane.registry import seeder
from syntara.execution_plane.registry.models import ExecutionPlanePlugin

pytestmark = pytest.mark.integration


def _reference(repository: str, digest: str) -> str:
    return f"{repository}@sha256:{digest * 64}"


@pytest.mark.asyncio
async def test_http_seed_installs_dependencies_and_updates_configured_image(
    monkeypatch: pytest.MonkeyPatch,
    test_db_session: AsyncSession,
) -> None:
    from syntara.execution_plane.registry.models import ExecutionPlaneCredentialRecipe, ExecutionPlaneIntegrationType

    for name in ("SCRIPT_PYTHON", "SCRIPT_BASH"):
        monkeypatch.setenv(f"RELATED_IMAGE_{name}", _reference("registry.example/workload", "a"))
    monkeypatch.setenv("RELATED_IMAGE_AO_HTTP", _reference("registry.example/workload", "a"))
    await seeder.seed_execution_plane_plugins(test_db_session)
    first = (
        await test_db_session.exec(select(ExecutionPlanePlugin).where(ExecutionPlanePlugin.name == "http-request"))
    ).one()
    original_id = first.id
    first.image_reference = _reference("registry.example/admin-http", "b")
    pinned_manifest = {**first.manifest, "metadata": {"name": "http-request", "description": "pinned contract"}}
    first.manifest = pinned_manifest
    test_db_session.add(first)
    await test_db_session.commit()
    monkeypatch.setenv("RELATED_IMAGE_AO_HTTP", _reference("registry.example/workload", "c"))
    await seeder.seed_execution_plane_plugins(test_db_session)
    second = (
        await test_db_session.exec(select(ExecutionPlanePlugin).where(ExecutionPlanePlugin.name == "http-request"))
    ).one()
    await test_db_session.refresh(second)
    assert second.id == original_id
    assert second.image_reference == _reference("registry.example/workload", "c")
    assert second.manifest == seeder._load_manifest("http-request.yaml", "http-request")
    integration = (
        await test_db_session.exec(
            select(ExecutionPlaneIntegrationType).where(
                ExecutionPlaneIntegrationType.integration_type_id == "syntara.http"
            )
        )
    ).one()
    recipe = (
        await test_db_session.exec(
            select(ExecutionPlaneCredentialRecipe).where(
                ExecutionPlaneCredentialRecipe.credential_recipe_id == "syntara.http.bearer"
            )
        )
    ).one()
    assert recipe.integration_type_id == integration.integration_type_id
