"""Seed Python and Bash Actions with configured workload images."""

from __future__ import annotations

import os
from datetime import UTC, datetime
from importlib.resources import files
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import structlog
import yaml
from sqlalchemy.dialects.postgresql import insert

from syntara.execution_plane.registry.models import (
    ExecutionPlaneCredentialRecipe,
    ExecutionPlaneIntegrationType,
    ExecutionPlanePlugin,
)
from syntara.workflow_core.models import NodeType

if TYPE_CHECKING:
    from sqlmodel.ext.asyncio.session import AsyncSession

logger = structlog.stdlib.get_logger(__name__)

_PLUGIN_SEEDS = (
    (
        "script-python",
        NodeType.SCRIPT_PYTHON,
        "syntara.script-python.script-python",
        "script-python.yaml",
        "RELATED_IMAGE_SCRIPT_PYTHON",
        "quay.io/aap/ansible-automation-platform/ao-python-rhel9:devel",
    ),
    (
        "script-bash",
        NodeType.SCRIPT_BASH,
        "syntara.script-bash.script-bash",
        "script-bash.yaml",
        "RELATED_IMAGE_SCRIPT_BASH",
        "quay.io/aap/ansible-automation-platform/ao-bash-rhel9:devel",
    ),
)


def _load_manifest(filename: str, expected_name: str) -> dict[str, Any]:
    """Load a packaged Action manifest and check its registry identity."""
    contents = files("syntara.execution_plane.registry.manifests").joinpath(filename).read_text(encoding="utf-8")
    manifest = yaml.safe_load(contents)
    if not isinstance(manifest, dict) or manifest.get("kind") != "Action":
        message = f"Packaged plugin manifest {filename!r} is not an Action"
        raise ValueError(message)
    metadata = manifest.get("metadata")
    if not isinstance(metadata, dict) or metadata.get("name") != expected_name:
        message = f"Packaged plugin manifest {filename!r} has the wrong Action name"
        raise ValueError(message)
    return manifest


def _configured_seeds() -> list[tuple[str, NodeType, str, str, str, str]]:
    """Enable HTTP only when its approved image has been configured."""
    seeds = list(_PLUGIN_SEEDS)
    if os.environ.get("RELATED_IMAGE_HTTP_REQUEST"):
        seeds.append(
            (
                "http-request",
                NodeType.HTTP_REQUEST,
                "syntara.http-request.http-request",
                "http-request.yaml",
                "RELATED_IMAGE_HTTP_REQUEST",
                os.environ["RELATED_IMAGE_HTTP_REQUEST"],
            )
        )
    return seeds


async def seed_execution_plane_plugins(session: AsyncSession) -> None:
    """Seed script Actions, allowing the operator to override their image refs."""
    now = datetime.now(UTC)
    rows = [
        {
            "id": uuid4(),
            "name": name,
            "node_type": node_type,
            "step_identity": step_identity,
            "manifest": _load_manifest(filename, name),
            "image_reference": os.environ.get(image_env_var) or image_reference,
            "created_at": now,
            "updated_at": now,
            "labels": {},
        }
        for name, node_type, step_identity, filename, image_env_var, image_reference in _configured_seeds()
    ]
    statement = insert(ExecutionPlanePlugin).values(rows)
    statement = statement.on_conflict_do_update(
        index_elements=[ExecutionPlanePlugin.name],
        set_={
            "step_identity": statement.excluded.step_identity,
            "node_type": statement.excluded.node_type,
            "manifest": statement.excluded.manifest,
            "image_reference": statement.excluded.image_reference,
            "updated_at": now,
        },
    )
    await session.exec(statement)
    if any(row["name"] == "http-request" for row in rows):
        await _seed_http_credentials(session)
    await session.commit()
    logger.info("execution_plane_plugins.seeded", count=len(rows))


async def _seed_http_credentials(session: AsyncSession) -> None:
    """Install the HTTP integration and recipe in the Action seed transaction."""
    for model, filename, identity_field in (
        (ExecutionPlaneIntegrationType, "http-integration.yaml", "integration_type_id"),
        (ExecutionPlaneCredentialRecipe, "http-bearer.yaml", "credential_recipe_id"),
    ):
        manifest = yaml.safe_load(files("syntara.execution_plane.registry.manifests").joinpath(filename).read_text())
        values = {"id": uuid4(), identity_field: manifest["spec"]["id"], "manifest": manifest, "labels": {}}
        if model is ExecutionPlaneCredentialRecipe:
            values["integration_type_id"] = manifest["spec"]["integrationType"]
        statement = insert(model).values(values)
        await session.exec(
            statement.on_conflict_do_update(
                index_elements=[identity_field],
                set_={"manifest": statement.excluded.manifest},
            )
        )
