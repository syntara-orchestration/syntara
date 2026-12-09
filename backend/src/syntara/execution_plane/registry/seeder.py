"""Seed packaged Action manifests with configured workload images."""

from __future__ import annotations

import json
import os
from datetime import UTC, datetime
from importlib.resources import files
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

import structlog
import yaml
from sqlalchemy.dialects.postgresql import insert

from syntara.core.config.base import get_settings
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
        None,
    ),
    (
        "script-bash",
        NodeType.SCRIPT_BASH,
        "syntara.script-bash.script-bash",
        "script-bash.yaml",
        "RELATED_IMAGE_SCRIPT_BASH",
        "quay.io/aap/ansible-automation-platform/ao-bash-rhel9:devel",
        None,
    ),
    (
        "ao-task-agent",
        NodeType.AGENTIC,
        "syntara.ao-task-agent.ao-task-agent",
        "ao-task-agent.yaml",
        None,
        "quay.io/aap/ansible-automation-platform/ao-task-agent-rhel9:devel",
        "ao-task-agent-resolved-execution.json",
    ),
    (
        "aap-wf",
        NodeType.AAP_WORKFLOW_JOB_TEMPLATE,
        "syntara.aap.aap-wf",
        "aap-wf.yaml",
        "RELATED_IMAGE_AAP_WF",
        "quay.io/aap/ansible-automation-platform/ao-aap-wf-rhel9:devel",
        None,
    ),
    (
        "aap-job",
        NodeType.AAP_JOB_TEMPLATE,
        "syntara.aap-job.aap-job",
        "aap-job.yaml",
        "RELATED_IMAGE_AO_AAP_JOB",
        "quay.io/aap/ansible-automation-platform/ao-aap-job-rhel9:devel",
        None,
    ),
)

# (integration_type_id, manifest name, filename)
_INTEGRATION_TYPE_SEEDS = (("syntara.aap", "aap", "integration-aap.yaml"),)

# (credential_recipe_id, integration_type_id, manifest name, filename)
_CREDENTIAL_RECIPE_SEEDS = (("syntara.aap.credential", "syntara.aap", "aap-credential", "credential-aap.yaml"),)


def _load_manifest(filename: str, expected_name: str, expected_kind: str = "Action") -> dict[str, Any]:
    """Load a packaged manifest and check its registry identity."""
    contents = files("syntara.execution_plane.registry.manifests").joinpath(filename).read_text(encoding="utf-8")
    manifest = yaml.safe_load(contents)
    if not isinstance(manifest, dict) or manifest.get("kind") != expected_kind:
        message = f"Packaged manifest {filename!r} is not a {expected_kind}"
        raise ValueError(message)
    metadata = manifest.get("metadata")
    if not isinstance(metadata, dict) or metadata.get("name") != expected_name:
        message = f"Packaged manifest {filename!r} has the wrong {expected_kind} name"
        raise ValueError(message)
    return manifest


def _load_resolved_execution(filename: str | None, expected_identity: str) -> dict[str, Any] | None:
    """Load compiled SDK binding metadata paired with a packaged Action manifest."""
    if filename is None:
        return None
    contents = files("syntara.execution_plane.registry.manifests").joinpath(filename).read_text(encoding="utf-8")
    loaded: object = json.loads(contents)
    if not isinstance(loaded, dict):
        message = f"Packaged resolved execution data {filename!r} must be a JSON object"
        raise TypeError(message)
    document = cast("dict[str, Any]", loaded)
    bindings = document.get("bindings")
    if (
        not isinstance(bindings, list)
        or len(bindings) != 1
        or not isinstance(bindings[0], dict)
        or bindings[0].get("step_identity") != expected_identity
    ):
        message = f"Packaged resolved execution data {filename!r} has the wrong Action identity"
        raise ValueError(message)
    return document


def _resolve_image_reference(name: str, image_env_var: str | None, default: str) -> str:
    if name == "ao-task-agent":
        return get_settings().agent_runtime_image
    if image_env_var is None:
        return default
    return os.environ.get(image_env_var) or default


def _configured_seeds() -> list[tuple[str, NodeType, str, str, str | None, str, str | None]]:
    """Enable HTTP only when its approved image has been configured."""
    seeds = list(_PLUGIN_SEEDS)
    image_env_var = next(
        (name for name in ("RELATED_IMAGE_AO_HTTP", "RELATED_IMAGE_HTTP_REQUEST") if os.environ.get(name)),
        None,
    )
    if image_env_var is not None:
        seeds.append(
            (
                "http-request",
                NodeType.HTTP_REQUEST,
                "syntara.http-request.http-request",
                "http-request.yaml",
                image_env_var,
                os.environ[image_env_var],
                None,
            )
        )
    return seeds


async def seed_execution_plane_plugins(session: AsyncSession) -> None:
    """Idempotently seed packaged Actions, applying configured image overrides."""
    now = datetime.now(UTC)

    integration_rows = [
        {
            "id": uuid4(),
            "integration_type_id": integration_type_id,
            "manifest": _load_manifest(filename, name, "IntegrationType"),
            "created_at": now,
            "updated_at": now,
            "labels": {},
        }
        for integration_type_id, name, filename in _INTEGRATION_TYPE_SEEDS
    ]
    integration_statement = insert(ExecutionPlaneIntegrationType).values(integration_rows)
    integration_statement = integration_statement.on_conflict_do_update(
        index_elements=[ExecutionPlaneIntegrationType.integration_type_id],
        set_={
            "manifest": integration_statement.excluded.manifest,
            "updated_at": now,
        },
    )
    await session.exec(integration_statement)

    recipe_rows = [
        {
            "id": uuid4(),
            "credential_recipe_id": credential_recipe_id,
            "integration_type_id": integration_type_id,
            "manifest": _load_manifest(filename, name, "CredentialRecipe"),
            "created_at": now,
            "updated_at": now,
            "labels": {},
        }
        for credential_recipe_id, integration_type_id, name, filename in _CREDENTIAL_RECIPE_SEEDS
    ]
    recipe_statement = insert(ExecutionPlaneCredentialRecipe).values(recipe_rows)
    recipe_statement = recipe_statement.on_conflict_do_update(
        index_elements=[ExecutionPlaneCredentialRecipe.credential_recipe_id],
        set_={
            "integration_type_id": recipe_statement.excluded.integration_type_id,
            "manifest": recipe_statement.excluded.manifest,
            "updated_at": now,
        },
    )
    await session.exec(recipe_statement)

    rows = [
        {
            "id": uuid4(),
            "name": name,
            "node_type": node_type,
            "step_identity": step_identity,
            "manifest": _load_manifest(filename, name),
            "image_reference": _resolve_image_reference(name, image_env_var, image_reference),
            "resolved_execution": _load_resolved_execution(resolved_filename, step_identity),
            "created_at": now,
            "updated_at": now,
            "labels": {},
        }
        for (
            name,
            node_type,
            step_identity,
            filename,
            image_env_var,
            image_reference,
            resolved_filename,
        ) in _configured_seeds()
    ]
    statement = insert(ExecutionPlanePlugin).values(rows)
    statement = statement.on_conflict_do_update(
        index_elements=[ExecutionPlanePlugin.name],
        set_={
            "step_identity": statement.excluded.step_identity,
            "node_type": statement.excluded.node_type,
            "manifest": statement.excluded.manifest,
            "resolved_execution": statement.excluded.resolved_execution,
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
    """Install the HTTP credential type and recipe in the Action seed transaction."""
    for model, filename, identity_field in (
        (ExecutionPlaneIntegrationType, "http-credential-type.yaml", "integration_type_id"),
        (ExecutionPlaneCredentialRecipe, "http-bearer.yaml", "credential_recipe_id"),
        (ExecutionPlaneCredentialRecipe, "http-credential.yaml", "credential_recipe_id"),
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
