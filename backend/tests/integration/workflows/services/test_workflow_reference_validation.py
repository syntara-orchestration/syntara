"""Integration tests for save-time workflow reference validation.

Tests validate_workflow_references against a real database, covering
every combination of integration type, resource type, and failure mode.
"""

from collections.abc import Awaitable, Callable
from typing import Any
from unittest.mock import MagicMock
from uuid import UUID, uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.engine import clear_authz_cache
from syntara.authz.evaluator import evaluate_policy_input
from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.authz.models import Policy, Role, RoleAssignment
from syntara.core.exceptions import SafeValueError
from syntara.core.models import Group, User
from syntara.forms.exceptions import FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE
from syntara.integrations.models.integration import (
    Integration,
    IntegrationProjectAssignment,
    IntegrationScope,
    IntegrationType,
)
from syntara.integrations.models.llm_model import LLMModel
from syntara.service_accounts.models.service_account import ServiceAccount
from syntara.tool_manager.models.tool import Tool, ToolStatus
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationSeverity
from syntara.workflows.validators.workflow_integrations import (
    validate_workflow_references,
)

# ---------------------------------------------------------------------------
# Shared helpers — build workflow definitions for each node type
# ---------------------------------------------------------------------------


def _aap_definition(integration_id: str) -> dict[str, Any]:
    """Workflow definition with a single AAP Job Template node."""
    return {
        "schema_version": "2.1.0",
        "triggers": [{"id": "trigger-0", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "node-1",
                "type": "aap_job_template",
                "parameters": {"integration_id": integration_id, "credential_id": "", "job_template_id": 1},
            }
        ],
        "edges": [{"from": "trigger-0", "to": "node-1"}],
    }


def _agentic_definition(
    *,
    integration_ids: list[str] | None = None,
    llm_model_id: str | None = None,
    tool_ids: list[str] | None = None,
    tool_strategy: str | None = None,
) -> dict[str, Any]:
    """Workflow definition with a single Task Agent (agentic) node."""
    params: dict[str, Any] = {"prompt": "test"}
    if integration_ids is not None:
        params["integration_connections"] = [{"integration_id": iid, "credential_id": ""} for iid in integration_ids]
    if llm_model_id is not None:
        params["llm_model_id"] = llm_model_id
    if tool_strategy is not None:
        params["tool_selection_strategy"] = tool_strategy
    if tool_ids is not None:
        params["tool_selections"] = tool_ids
    return {
        "schema_version": "2.1.0",
        "triggers": [{"id": "trigger-0", "type": "manual_trigger", "parameters": {}}],
        "nodes": [{"id": "node-1", "type": "agentic", "parameters": params}],
        "edges": [{"from": "trigger-0", "to": "node-1"}],
    }


# ---------------------------------------------------------------------------
# Shared helpers — create DB records
# ---------------------------------------------------------------------------


async def _create_integration(
    session: AsyncSession,
    user: User,
    *,
    integration_type: str = IntegrationType.MCP_SERVER,
    scope: str = IntegrationScope.GLOBAL,
    enabled: bool = True,
    name: str | None = None,
) -> Integration:
    integration = Integration(
        name=name or f"intg-{uuid4().hex[:8]}",
        integration_type=integration_type,
        scope=scope,
        enabled=enabled,
        created_by=user.id,
        updated_by=user.id,
    )
    session.add(integration)
    await session.flush()
    return integration


async def _assign_to_project(session: AsyncSession, integration: Integration, project_id: UUID) -> None:
    session.add(IntegrationProjectAssignment(integration_id=integration.id, project_id=project_id))
    await session.flush()


async def _create_llm_model(
    session: AsyncSession,
    user: User,
    integration: Integration,
    *,
    enabled: bool = True,
    name: str | None = None,
) -> LLMModel:
    model = LLMModel(
        integration_id=integration.id,
        model_id=f"model-{uuid4().hex[:8]}",
        name=name or f"model-{uuid4().hex[:8]}",
        enabled=enabled,
        created_by=user.id,
    )
    session.add(model)
    await session.flush()
    return model


async def _create_tool(
    session: AsyncSession,
    user: User,
    integration: Integration,
    *,
    enabled: bool = True,
    name: str | None = None,
) -> Tool:
    tool_name = name or f"tool-{uuid4().hex[:8]}"
    tool = Tool(
        name=tool_name,
        namespaced_name=f"{integration.name}/{tool_name}",
        integration_id=integration.id,
        enabled=enabled,
        status=ToolStatus.AVAILABLE,
        created_by=user.id,
        updated_by=user.id,
    )
    session.add(tool)
    await session.flush()
    return tool


async def _create_project(session: AsyncSession, user: User) -> UUID:
    from syntara.authz.models import Project

    project = Project(name=f"project-{uuid4().hex[:8]}", created_by=user.id)
    session.add(project)
    await session.flush()
    return project.id


# ---------------------------------------------------------------------------
# Integration validation (AAP, MCP, LLM Provider)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestIntegrationValidation:
    """Existence, enabled, scope, and type checks for all integration types (AAP, MCP, LLM Provider)."""

    # --- AAP (via integration_id on aap_job_template nodes) ---

    async def test_valid_global_aap_passes(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(
            test_db_session, test_user, integration_type=IntegrationType.ANSIBLE_AUTOMATION_PLATFORM
        )
        definition = _aap_definition(str(intg.id))
        await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_valid_in_scope_aap_passes(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.ANSIBLE_AUTOMATION_PLATFORM,
            scope=IntegrationScope.PROJECT,
        )
        await _assign_to_project(test_db_session, intg, test_project_id)
        definition = _aap_definition(str(intg.id))
        await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_deleted_aap_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        definition = _aap_definition(str(uuid4()))
        with pytest.raises(SafeValueError, match="no longer available"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_disabled_aap_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.ANSIBLE_AUTOMATION_PLATFORM,
            enabled=False,
            name="disabled-aap",
        )
        definition = _aap_definition(str(intg.id))
        with pytest.raises(SafeValueError, match="'disabled-aap' is disabled"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_out_of_scope_aap_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        other_project = await _create_project(test_db_session, test_user)
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.ANSIBLE_AUTOMATION_PLATFORM,
            scope=IntegrationScope.PROJECT,
            name="scoped-aap",
        )
        await _assign_to_project(test_db_session, intg, other_project)
        definition = _aap_definition(str(intg.id))
        with pytest.raises(SafeValueError, match="not accessible"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_wrong_type_mcp_in_aap_node_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(
            test_db_session, test_user, integration_type=IntegrationType.MCP_SERVER, name="my-mcp"
        )
        definition = _aap_definition(str(intg.id))
        with pytest.raises(SafeValueError, match="'my-mcp' is type 'mcp_server'"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    # --- MCP (via integration_connections on agentic nodes) ---

    async def test_valid_global_mcp_passes(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user, integration_type=IntegrationType.MCP_SERVER)
        definition = _agentic_definition(integration_ids=[str(intg.id)])
        await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_valid_in_scope_mcp_passes(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.MCP_SERVER,
            scope=IntegrationScope.PROJECT,
        )
        await _assign_to_project(test_db_session, intg, test_project_id)
        definition = _agentic_definition(integration_ids=[str(intg.id)])
        await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_deleted_mcp_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        definition = _agentic_definition(integration_ids=[str(uuid4())])
        with pytest.raises(SafeValueError, match="no longer available"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_disabled_mcp_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.MCP_SERVER,
            enabled=False,
            name="disabled-mcp",
        )
        definition = _agentic_definition(integration_ids=[str(intg.id)])
        with pytest.raises(SafeValueError, match="'disabled-mcp' is disabled"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_out_of_scope_mcp_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        other_project = await _create_project(test_db_session, test_user)
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.MCP_SERVER,
            scope=IntegrationScope.PROJECT,
            name="scoped-mcp",
        )
        await _assign_to_project(test_db_session, intg, other_project)
        definition = _agentic_definition(integration_ids=[str(intg.id)])
        with pytest.raises(SafeValueError, match="not accessible"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_wrong_type_aap_in_mcp_connection_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.ANSIBLE_AUTOMATION_PLATFORM,
            name="my-aap",
        )
        definition = _agentic_definition(integration_ids=[str(intg.id)])
        with pytest.raises(SafeValueError, match="'my-aap' is type 'ansible_automation_platform'"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    # --- LLM Provider (checked via llm_model_id → parent integration) ---

    async def test_disabled_llm_provider_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.LLM_PROVIDER,
            enabled=False,
            name="disabled-llm-provider",
        )
        model = await _create_llm_model(test_db_session, test_user, intg)
        definition = _agentic_definition(llm_model_id=str(model.id))
        with pytest.raises(SafeValueError, match="'disabled-llm-provider' is disabled"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_out_of_scope_llm_provider_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        other_project = await _create_project(test_db_session, test_user)
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.LLM_PROVIDER,
            scope=IntegrationScope.PROJECT,
        )
        await _assign_to_project(test_db_session, intg, other_project)
        model = await _create_llm_model(test_db_session, test_user, intg)
        definition = _agentic_definition(llm_model_id=str(model.id))
        with pytest.raises(SafeValueError, match="not accessible"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_wrong_type_model_on_mcp_provider_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(
            test_db_session,
            test_user,
            integration_type=IntegrationType.MCP_SERVER,
            name="not-an-llm",
        )
        model = await _create_llm_model(test_db_session, test_user, intg)
        definition = _agentic_definition(llm_model_id=str(model.id))
        with pytest.raises(SafeValueError, match="'not-an-llm' is type 'mcp_server'"):
            await validate_workflow_references(test_db_session, definition, test_project_id)


# ---------------------------------------------------------------------------
# LLM Model validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestLLMModelValidation:
    """Existence and enabled checks for LLM model references (llm_model_id on agentic nodes)."""

    async def test_valid_enabled_model_passes(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user, integration_type=IntegrationType.LLM_PROVIDER)
        model = await _create_llm_model(test_db_session, test_user, intg)
        definition = _agentic_definition(llm_model_id=str(model.id))
        await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_deleted_model_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        definition = _agentic_definition(llm_model_id=str(uuid4()))
        with pytest.raises(SafeValueError, match="no longer available"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_disabled_model_rejects(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user, integration_type=IntegrationType.LLM_PROVIDER)
        model = await _create_llm_model(test_db_session, test_user, intg, enabled=False, name="gpt-disabled")
        definition = _agentic_definition(llm_model_id=str(model.id))
        with pytest.raises(SafeValueError, match="'gpt-disabled' is disabled"):
            await validate_workflow_references(test_db_session, definition, test_project_id)


# ---------------------------------------------------------------------------
# LLM Model validation — import mode (is_import=True)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestLLMModelImportCleanup:
    """When is_import=True, missing/disabled LLM models are cleared with warnings instead of errors."""

    async def test_deleted_model_cleared_on_import(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        deleted_id = str(uuid4())
        definition = _agentic_definition(llm_model_id=deleted_id)
        findings = await validate_workflow_references(test_db_session, definition, test_project_id, is_import=True)
        assert len(findings) == 1
        assert findings[0].severity == "warning"
        assert "no longer available" in findings[0].message
        assert findings[0].node_id == "node-1"
        assert "llm_model_id" not in definition["nodes"][0]["parameters"]

    async def test_disabled_model_cleared_on_import(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user, integration_type=IntegrationType.LLM_PROVIDER)
        model = await _create_llm_model(test_db_session, test_user, intg, enabled=False, name="gpt-disabled")
        definition = _agentic_definition(llm_model_id=str(model.id))
        findings = await validate_workflow_references(test_db_session, definition, test_project_id, is_import=True)
        assert len(findings) == 1
        assert findings[0].severity == "warning"
        assert "no longer available" in findings[0].message
        assert "llm_model_id" not in definition["nodes"][0]["parameters"]

    async def test_valid_model_not_cleared_on_import(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user, integration_type=IntegrationType.LLM_PROVIDER)
        model = await _create_llm_model(test_db_session, test_user, intg)
        definition = _agentic_definition(llm_model_id=str(model.id))
        findings = await validate_workflow_references(test_db_session, definition, test_project_id, is_import=True)
        assert findings == []
        assert definition["nodes"][0]["parameters"]["llm_model_id"] == str(model.id)

    async def test_save_mode_still_rejects_deleted_model(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        definition = _agentic_definition(llm_model_id=str(uuid4()))
        with pytest.raises(SafeValueError, match="no longer available"):
            await validate_workflow_references(test_db_session, definition, test_project_id, is_import=False)


def _webhook_trigger_definition(
    *,
    trigger_type: str = "webhook_trigger",
    trigger_id: str = "snow_trigger",
    service_account_ids: list[str] | None = None,
    webhook_path: str = "import-hook",
) -> dict[str, Any]:
    parameters: dict[str, Any] = {"webhook_path": webhook_path}
    if service_account_ids is not None:
        parameters["authorized_service_account_ids"] = service_account_ids
    return {
        "schema_version": "2.1.0",
        "triggers": [
            {
                "id": trigger_id,
                "type": trigger_type,
                "parameters": parameters,
            }
        ],
        "nodes": [{"id": "node-1", "type": "task", "parameters": {}}],
        "edges": [{"from": trigger_id, "to": "node-1"}],
    }


async def _create_service_account(
    session: AsyncSession,
    user: User,
    project_id: UUID | None,
    *,
    name: str | None = None,
) -> ServiceAccount:
    sa = ServiceAccount(
        id=uuid4(),
        name=name or f"sa-{uuid4().hex[:8]}",
        client_id=f"nx_sa_{uuid4().hex[:16]}",
        hashed_secret="$argon2id$v=19$m=65536,t=3,p=4$test",  # noqa: S106
        project_id=project_id,
        created_by=user.id,
    )
    session.add(sa)
    await session.flush()
    return sa


# ---------------------------------------------------------------------------
# Webhook service account validation — import mode (is_import=True)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestWebhookServiceAccountImportWarnings:
    """Missing webhook SA IDs produce warnings on import and are stripped from the definition."""

    @pytest.fixture
    def reader(self) -> MagicMock:
        evaluator = MagicMock()
        evaluator.evaluate.return_value = {"allow": True}
        return evaluator

    async def test_foreign_sa_warns_on_import(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID, reader: MagicMock
    ) -> None:
        foreign_id = str(uuid4())
        definition = _webhook_trigger_definition(service_account_ids=[foreign_id])
        findings = await validate_workflow_references(
            test_db_session, definition, test_project_id, is_import=True, user=test_user, evaluator=reader
        )
        assert len(findings) == 1
        assert findings[0].severity == "warning"
        assert "service account(s)" in findings[0].message
        assert findings[0].node_id == "snow_trigger"
        assert definition["triggers"][0]["parameters"]["authorized_service_account_ids"] == []

    async def test_valid_project_sa_no_warning_on_import(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID, reader: MagicMock
    ) -> None:
        sa = await _create_service_account(test_db_session, test_user, test_project_id)
        definition = _webhook_trigger_definition(service_account_ids=[str(sa.id)])
        findings = await validate_workflow_references(
            test_db_session, definition, test_project_id, is_import=True, user=test_user, evaluator=reader
        )
        assert findings == []
        assert definition["triggers"][0]["parameters"]["authorized_service_account_ids"] == [str(sa.id)]

    @pytest.mark.parametrize("trigger_type", ["webhook_trigger", "eda_trigger"])
    async def test_unreadable_project_account_is_removed_on_import(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID, trigger_type: str
    ) -> None:
        account = await _create_service_account(test_db_session, test_user, test_project_id)
        test_db_session.add(
            RoleAssignment(principal_id=test_user.id, role_name="project-user", project_id=test_project_id)
        )
        await test_db_session.flush()
        definition = _webhook_trigger_definition(
            trigger_type=trigger_type, trigger_id="imported_trigger", service_account_ids=[str(account.id)]
        )
        evaluator = MagicMock()
        evaluator.evaluate.side_effect = evaluate_policy_input

        findings = await validate_workflow_references(
            test_db_session, definition, test_project_id, is_import=True, user=test_user, evaluator=evaluator
        )

        assert definition["triggers"][0]["parameters"]["authorized_service_account_ids"] == []
        assert len(findings) == 1
        finding = findings[0]
        assert finding.node_id == "imported_trigger"
        assert finding.severity == "warning"
        assert finding.message == (
            "1 authorized service account(s) were removed during import because "
            "they are unavailable for this workflow or you do not have permission to read them"
        )

    async def test_foreign_sa_rejected_on_save(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID, reader: MagicMock
    ) -> None:
        foreign_id = str(uuid4())
        definition = _webhook_trigger_definition(service_account_ids=[foreign_id])
        with pytest.raises(AuthorizationDeniedError):
            await validate_workflow_references(
                test_db_session, definition, test_project_id, user=test_user, evaluator=reader
            )

    async def test_eda_trigger_foreign_sa_warns_on_import(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID, reader: MagicMock
    ) -> None:
        foreign_id = str(uuid4())
        definition = _webhook_trigger_definition(
            trigger_type="eda_trigger",
            trigger_id="eda_trigger_1",
            service_account_ids=[foreign_id],
        )
        findings = await validate_workflow_references(
            test_db_session, definition, test_project_id, is_import=True, user=test_user, evaluator=reader
        )
        assert len(findings) == 1
        assert findings[0].node_id == "eda_trigger_1"
        assert definition["triggers"][0]["parameters"]["authorized_service_account_ids"] == []

    async def test_mixed_sas_keeps_project_sa_on_import(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID, reader: MagicMock
    ) -> None:
        sa = await _create_service_account(test_db_session, test_user, test_project_id)
        foreign_id = str(uuid4())
        definition = _webhook_trigger_definition(service_account_ids=[foreign_id, str(sa.id)])
        findings = await validate_workflow_references(
            test_db_session, definition, test_project_id, is_import=True, user=test_user, evaluator=reader
        )
        assert len(findings) == 1
        assert definition["triggers"][0]["parameters"]["authorized_service_account_ids"] == [str(sa.id)]

    async def test_project_account_binding_requires_read_when_added(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        account = await _create_service_account(test_db_session, test_user, test_project_id)
        global_account = await _create_service_account(test_db_session, test_user, None)
        definition = _webhook_trigger_definition(service_account_ids=[str(account.id)])
        global_definition = _webhook_trigger_definition(service_account_ids=[str(global_account.id)])
        reader = MagicMock()
        reader.evaluate.side_effect = evaluate_policy_input
        test_db_session.add(
            RoleAssignment(principal_id=test_user.id, role_name="project-auditor", project_id=test_project_id)
        )
        await test_db_session.flush()
        assert (
            await validate_workflow_references(
                test_db_session, definition, test_project_id, user=test_user, evaluator=reader
            )
            == []
        )
        with pytest.raises(AuthorizationDeniedError):
            await validate_workflow_references(
                test_db_session, global_definition, test_project_id, user=test_user, evaluator=reader
            )

        deny_policy = Policy(
            name="deny-account-read",
            statements=[{"effect": "deny", "actions": ["service_account:read"], "scope": "any"}],
        )
        deny_role = Role(name="account-read-denied", policy_names=[deny_policy.name])
        test_db_session.add_all([deny_policy, deny_role])
        await test_db_session.flush()
        test_db_session.add_all(
            [
                RoleAssignment(principal_id=test_user.id, role_name="auditor"),
                RoleAssignment(principal_id=test_user.id, role_name=deny_role.name, project_id=test_project_id),
            ]
        )
        await test_db_session.flush()
        clear_authz_cache()
        assert (
            await validate_workflow_references(
                test_db_session, global_definition, test_project_id, user=test_user, evaluator=reader
            )
            == []
        )
        with pytest.raises(AuthorizationDeniedError):
            await validate_workflow_references(
                test_db_session, definition, test_project_id, user=test_user, evaluator=reader
            )
        assert (
            await validate_workflow_references(
                test_db_session,
                definition,
                test_project_id,
                user=test_user,
                evaluator=reader,
                previous_definition=definition,
            )
            == []
        )

    async def test_malformed_trigger_parameters_do_not_crash(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        """Non-dict trigger parameters must not turn schema violations into server errors."""
        definition: dict[str, Any] = {
            "schema_version": "2.0.0",
            "triggers": [
                {"id": "bad_params", "type": "webhook_trigger", "parameters": "not-a-dict"},
                {
                    "id": "bad_ids",
                    "type": "webhook_trigger",
                    "parameters": {"authorized_service_account_ids": "not-a-list"},
                },
            ],
            "nodes": [{"id": "node-1", "type": "task", "parameters": {}}],
            "edges": [{"from": "bad_params", "to": "node-1"}],
        }
        assert await validate_workflow_references(test_db_session, definition, test_project_id, user=test_user) == []
        import_findings = await validate_workflow_references(
            test_db_session, definition, test_project_id, is_import=True, user=test_user
        )
        assert import_findings == []
        # Malformed shapes are left untouched; the definition validator reports
        # them separately as schema violations.
        assert definition["triggers"][0]["parameters"] == "not-a-dict"
        assert definition["triggers"][1]["parameters"]["authorized_service_account_ids"] == "not-a-list"

    async def test_global_binding_requires_read_only_when_added(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID, reader: MagicMock
    ) -> None:
        account = await _create_service_account(test_db_session, test_user, None)
        definition = _webhook_trigger_definition(service_account_ids=[str(account.id)])
        assert (
            await validate_workflow_references(
                test_db_session, definition, test_project_id, user=test_user, evaluator=reader
            )
            == []
        )
        reader.evaluate.return_value = {"allow": False, "deny": True}
        clear_authz_cache()
        with pytest.raises(AuthorizationDeniedError):
            await validate_workflow_references(
                test_db_session, definition, test_project_id, user=test_user, evaluator=reader
            )
        assert (
            await validate_workflow_references(
                test_db_session,
                definition,
                test_project_id,
                user=test_user,
                evaluator=reader,
                previous_definition=definition,
            )
            == []
        )
        findings = await validate_workflow_references(
            test_db_session, definition, test_project_id, is_import=True, user=test_user, evaluator=reader
        )
        assert findings
        assert definition["triggers"][0]["parameters"]["authorized_service_account_ids"] == []


# ---------------------------------------------------------------------------
# Tool validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestToolValidation:
    """Auto-clear and warning findings for unavailable tools (tool_selections on agentic nodes)."""

    async def test_all_tools_available_no_findings(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user)
        tools = [await _create_tool(test_db_session, test_user, intg) for _ in range(3)]
        definition = _agentic_definition(
            integration_ids=[str(intg.id)],
            tool_strategy="SELECTED",
            tool_ids=[str(t.id) for t in tools],
        )
        findings = await validate_workflow_references(test_db_session, definition, test_project_id)
        assert findings == []
        assert len(definition["nodes"][0]["parameters"]["tool_selections"]) == 3

    async def test_some_deleted_tools_auto_cleared(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user)
        tool_a = await _create_tool(test_db_session, test_user, intg)
        tool_b = await _create_tool(test_db_session, test_user, intg)
        deleted_id = str(uuid4())
        definition = _agentic_definition(
            integration_ids=[str(intg.id)],
            tool_strategy="SELECTED",
            tool_ids=[str(tool_a.id), deleted_id, str(tool_b.id)],
        )
        findings = await validate_workflow_references(test_db_session, definition, test_project_id)
        assert len(findings) == 1
        assert findings[0].severity == "warning"
        assert "1 previously selected tool(s)" in findings[0].message
        assert definition["nodes"][0]["parameters"]["tool_selections"] == [str(tool_a.id), str(tool_b.id)]

    async def test_some_disabled_tools_auto_cleared(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user)
        tool_ok = await _create_tool(test_db_session, test_user, intg)
        tool_disabled = await _create_tool(test_db_session, test_user, intg, enabled=False)
        definition = _agentic_definition(
            integration_ids=[str(intg.id)],
            tool_strategy="SELECTED",
            tool_ids=[str(tool_ok.id), str(tool_disabled.id)],
        )
        findings = await validate_workflow_references(test_db_session, definition, test_project_id)
        assert len(findings) == 1
        assert definition["nodes"][0]["parameters"]["tool_selections"] == [str(tool_ok.id)]

    async def test_all_tools_unavailable_switches_to_none(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user)
        definition = _agentic_definition(
            integration_ids=[str(intg.id)],
            tool_strategy="SELECTED",
            tool_ids=[str(uuid4()), str(uuid4())],
        )
        findings = await validate_workflow_references(test_db_session, definition, test_project_id)
        assert len(findings) == 1
        assert "2 previously selected tool(s)" in findings[0].message
        params = definition["nodes"][0]["parameters"]
        assert params["tool_selection_strategy"] == "NONE"
        assert "tool_selections" not in params

    async def test_all_strategy_skips_tool_validation(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user)
        definition = _agentic_definition(integration_ids=[str(intg.id)], tool_strategy="ALL")
        findings = await validate_workflow_references(test_db_session, definition, test_project_id)
        assert findings == []

    async def test_finding_includes_node_id(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        intg = await _create_integration(test_db_session, test_user)
        definition = _agentic_definition(
            integration_ids=[str(intg.id)],
            tool_strategy="SELECTED",
            tool_ids=[str(uuid4())],
        )
        findings = await validate_workflow_references(test_db_session, definition, test_project_id)
        assert len(findings) == 1
        assert findings[0].node_id == "node-1"


def _form_prompt_definition(responder_users: list[str], responder_groups: list[str]) -> dict[str, Any]:
    """Workflow definition with a single Form Prompt node."""
    params: dict[str, Any] = {
        "form_definition": {"fields": [{"type": "text", "value_name": "answer", "label": "Answer"}]},
    }
    if responder_users:
        params["responder_users"] = responder_users
    if responder_groups:
        params["responder_groups"] = responder_groups
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "trigger-0", "type": "manual_trigger", "parameters": {}}],
        "nodes": [{"id": "node-1", "type": "form_prompt", "parameters": params}],
        "edges": [{"from": "trigger-0", "to": "node-1"}],
    }


async def _responder_names(
    session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    user_kinds: list[str],
    group_kinds: list[str],
) -> tuple[list[str], list[str]]:
    """Create responders by kind and return their usernames and group names.

    User kinds: "enabled", "disabled", "missing", or "template" (a ${...} entry).
    Group kinds: "existing" or "missing".
    """
    usernames: list[str] = []
    for kind in user_kinds:
        if kind == "enabled":
            usernames.append((await user_factory()).username)
        elif kind == "disabled":
            usernames.append((await user_factory(is_enabled=False)).username)
        elif kind == "template":
            usernames.append("${producer.output.approver}")
        else:
            usernames.append(f"ghost-{uuid4().hex[:8]}")

    group_names: list[str] = []
    for kind in group_kinds:
        if kind == "existing":
            group = Group(name=f"responders-{uuid4().hex[:8]}", description="", labels={})
            session.add(group)
            await session.flush()
            group_names.append(group.name)
        else:
            group_names.append(f"ghost-group-{uuid4().hex[:8]}")

    return usernames, group_names


# ---------------------------------------------------------------------------
# Form prompt responder validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestFormPromptResponderValidation:
    """Error only when no listed user exists and is enabled and no listed group exists."""

    @pytest.mark.parametrize(
        ("user_kinds", "group_kinds", "expected_field_path"),
        [
            pytest.param(["missing"], [], "parameters.responder_users", id="missing-user"),
            pytest.param([], ["missing"], "parameters.responder_groups", id="missing-group"),
            pytest.param(["missing"], ["missing"], "parameters.responder_users", id="missing-user-and-group"),
            pytest.param(["disabled"], [], "parameters.responder_users", id="disabled-user"),
            pytest.param(["disabled", "missing"], [], "parameters.responder_users", id="disabled-and-missing-users"),
        ],
    )
    async def test_nobody_could_respond_is_error(
        self,
        test_db_session: AsyncSession,
        test_project_id: UUID,
        user_factory: Callable[..., Awaitable[User]],
        user_kinds: list[str],
        group_kinds: list[str],
        expected_field_path: str,
    ) -> None:
        usernames, group_names = await _responder_names(test_db_session, user_factory, user_kinds, group_kinds)

        findings = await validate_workflow_references(
            test_db_session, _form_prompt_definition(usernames, group_names), test_project_id
        )

        assert len(findings) == 1
        finding = findings[0]
        assert finding.severity == ValidationSeverity.error
        assert finding.category == ValidationCategory.invalid_reference
        assert finding.node_id == "node-1"
        assert finding.field_path == expected_field_path
        assert finding.message == FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE
        for name in usernames + group_names:
            assert name not in finding.message

    @pytest.mark.parametrize(
        ("user_kinds", "group_kinds"),
        [
            pytest.param(["enabled"], ["existing"], id="all-exist"),
            pytest.param(["enabled", "missing"], [], id="some-users-missing"),
            pytest.param(["missing"], ["existing"], id="existing-group-with-missing-user"),
            pytest.param(["enabled"], ["missing"], id="enabled-user-with-missing-group"),
            pytest.param(["disabled", "enabled"], [], id="disabled-with-enabled-user"),
            pytest.param(["disabled"], ["existing"], id="disabled-user-with-existing-group"),
            pytest.param(["template", "missing"], [], id="template-entry"),
        ],
    )
    async def test_someone_could_respond_has_no_findings(
        self,
        test_db_session: AsyncSession,
        test_project_id: UUID,
        user_factory: Callable[..., Awaitable[User]],
        user_kinds: list[str],
        group_kinds: list[str],
    ) -> None:
        usernames, group_names = await _responder_names(test_db_session, user_factory, user_kinds, group_kinds)

        findings = await validate_workflow_references(
            test_db_session, _form_prompt_definition(usernames, group_names), test_project_id
        )

        assert findings == []


# ---------------------------------------------------------------------------
# Edge cases and validation ordering
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestValidationEdgeCases:
    """Boundary conditions: no references, template expressions, multi-node, and validation ordering."""

    async def test_no_references_passes(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        definition = {
            "schema_version": "2.1.0",
            "triggers": [{"id": "trigger-0", "type": "manual_trigger", "parameters": {}}],
            "nodes": [{"id": "node-1", "type": "script_python", "parameters": {"code": "pass"}}],
            "edges": [{"from": "trigger-0", "to": "node-1"}],
        }
        findings = await validate_workflow_references(test_db_session, definition, test_project_id)
        assert findings == []

    async def test_template_expressions_skipped(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        definition = _aap_definition("{{ env.INTEGRATION_ID }}")
        findings = await validate_workflow_references(test_db_session, definition, test_project_id)
        assert findings == []

    async def test_multiple_nodes_first_bad_integration_blocks(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        good_intg = await _create_integration(test_db_session, test_user)
        definition = _agentic_definition(integration_ids=[str(good_intg.id), str(uuid4())])
        with pytest.raises(SafeValueError, match="no longer available"):
            await validate_workflow_references(test_db_session, definition, test_project_id)

    async def test_existence_checked_before_type(
        self, test_db_session: AsyncSession, test_user: User, test_project_id: UUID
    ) -> None:
        definition = _aap_definition(str(uuid4()))
        with pytest.raises(SafeValueError, match="no longer available"):
            await validate_workflow_references(test_db_session, definition, test_project_id)
