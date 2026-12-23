"""Service account service layer for business logic."""

from collections.abc import Iterable
from typing import Any
from uuid import UUID

import structlog
from sqlalchemy import delete as sa_delete
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.authz.audit.authorization_denied import AuthorizationDeniedEvent
from syntara.authz.audit.role_assignment import RoleAssignmentEvent
from syntara.authz.engine import AllowedProjectsResult
from syntara.authz.models.assignments import RoleAssignment
from syntara.authz.models.project import Project
from syntara.authz.resolver import step_type_deny_roles
from syntara.core.exceptions import SafeValueError, assert_project_id_unchanged
from syntara.core.models import User
from syntara.core.services import BaseService
from syntara.core.services.extensions import ConvertResourceMixin
from syntara.core.services.user_reference_resolution import UserReferenceResolverMixin
from syntara.core.utils.filters import Filter, FilterOperator
from syntara.service_accounts.exceptions import (
    ServiceAccountCreationRestrictedError,
    ServiceAccountNameConflictError,
    ServiceAccountNotFoundError,
)
from syntara.service_accounts.models.service_account import (
    ServiceAccount,
    ServiceAccountStatus,
    available_for_project,
)
from syntara.service_accounts.models.service_account_credential import ServiceAccountCredential
from syntara.service_accounts.schemas import ServiceAccountListResponse, ServiceAccountRead
from syntara.settings.cache.settings_cache import get_runtime_settings

logger = structlog.stdlib.get_logger(__name__)


def _filter_available_for_project(query: Any, field: Filter, _model: type[ServiceAccount]) -> Any:  # noqa: ANN401
    if field.operator != FilterOperator.EQ:
        msg = "available_for_project only supports equality"
        raise SafeValueError(msg)
    try:
        project_id = UUID(str(field.value))
    except ValueError as exc:
        msg = "available_for_project must be a valid project UUID"
        raise SafeValueError(msg) from exc
    return query.where(available_for_project(project_id))


class ServiceAccountConvertMixin(ConvertResourceMixin):
    """Convert ServiceAccount model to ServiceAccountRead response."""

    def convert_resource(self, resource: ServiceAccount) -> ServiceAccountRead:  # type: ignore[override]
        """Convert ServiceAccount to read schema."""
        return ServiceAccountRead.model_validate(resource)


class ServiceAccountService(UserReferenceResolverMixin, BaseService):
    """Service for service account business logic."""

    def __init__(self, session: AsyncSession, user: User) -> None:
        """Initialize with database session and current user."""
        super().__init__(session, user, convert_resource_mixin=ServiceAccountConvertMixin())

    async def create_service_account(
        self,
        name: str,
        project_id: UUID | None = None,
        *,
        description: str | None = None,
    ) -> ServiceAccount:
        """Create a new service account.

        A service account's permissions come from the roles assigned to it,
        so before the account exists the creating user's step-type write
        denies are made explicit on it: every deny-only step-type deny role
        the creator holds is assigned to the new account, keeping its
        project scope. A deny that lives in a role which also grants other
        permissions cannot be copied without over-granting, so creation
        fails closed instead.

        Args:
            name: Human-readable name.
            project_id: Project to create the service account in.
            description: Optional description.

        Returns:
            The created ServiceAccount.

        Raises:
            ServiceAccountNameConflictError: If name already exists in the project.
            ServiceAccountCreationRestrictedError: If the creator holds a
                step-type deny role that also grants other permissions.

        """
        deny_roles = await step_type_deny_roles(self.session, self.user.id)
        if deny_roles.mixed:
            self._audit_creation_denied(name, project_id, deny_roles.mixed)
            raise ServiceAccountCreationRestrictedError(deny_roles.mixed)

        service_account = ServiceAccount(
            name=name,
            description=description,
            status=ServiceAccountStatus.ACTIVE,
            project_id=project_id,
            created_by=self.user.id,
            updated_by=self.user.id,
        )

        self.session.add(service_account)

        copied_assignments = [
            RoleAssignment(
                principal_id=service_account.id,
                role_name=role_name,
                project_id=role_project_id,
            )
            for role_name, role_project_id in deny_roles.copyable
        ]
        for assignment in copied_assignments:
            self.session.add(assignment)

        try:
            await self.session.flush()
            await self.session.commit()
        except IntegrityError as e:
            await self.session.rollback()
            error_str = str(e.orig) if e.orig else str(e)
            if "service_accounts" in error_str and "name" in error_str:
                raise ServiceAccountNameConflictError(name) from e
            raise

        logger.info(
            "Service account created",
            service_account_id=str(service_account.id),
            project_id=str(project_id) if project_id else None,
        )

        for assignment in copied_assignments:
            self._audit_deny_role_copied(service_account, assignment)

        return service_account

    def _audit_deny_role_copied(self, service_account: ServiceAccount, assignment: RoleAssignment) -> None:
        """Log and audit one creator deny role assigned to a new service account."""
        logger.info(
            "Service account deny role copied",
            service_account_id=str(service_account.id),
            role_name=assignment.role_name,
            project_id=str(assignment.project_id) if assignment.project_id else None,
        )
        AuditEventDispatcher.dispatch(
            RoleAssignmentEvent(
                assignment_id=assignment.id,
                principal_type="service_account",
                principal_id=service_account.id,
                principal_name=service_account.name,
                role_name=assignment.role_name,
                action="assigned",
                project_id=assignment.project_id,
            ),
        )

    def _audit_creation_denied(self, name: str, project_id: UUID | None, role_names: list[str]) -> None:
        """Log and audit a service-account creation refused over a mixed deny role."""
        logger.warning(
            "Service account creation restricted by a mixed deny role",
            user_id=str(self.user.id),
            role_names=role_names,
            project_id=str(project_id) if project_id else None,
        )
        AuditEventDispatcher.dispatch(
            AuthorizationDeniedEvent(
                user_id=self.user.id,
                username=self.user.username,
                resource_id=name,
                resource_type="service_account",
                resource_name=name,
                action="create",
                denied_by=", ".join(role_names),
                context={"role_names": role_names},
            ),
        )

    async def to_read(self, service_account: ServiceAccount) -> ServiceAccountRead:
        """Convert a ServiceAccount to a read response (no secret)."""
        read = ServiceAccountRead.model_validate(service_account)
        if service_account.project_id is not None:
            read.project_name = await self._resolve_project_info(service_account.project_id)
        await self.resolve_user_references([read])
        return read

    async def _resolve_project_info(self, project_id: UUID) -> str | None:
        result = await self.session.exec(
            select(Project.name).where(
                Project.id == project_id,
            )
        )
        return result.first()

    async def _resolve_project_infos(self, project_ids: set[UUID]) -> dict[UUID, str]:
        if not project_ids:
            return {}
        result = await self.session.exec(
            select(Project.id, Project.name).where(
                Project.id.in_(project_ids),  # type: ignore[attr-defined]
            )
        )
        return dict(result.all())

    async def get_service_account(self, service_account_id: UUID) -> ServiceAccount:
        """Get a service account by ID.

        Raises:
            ServiceAccountNotFoundError: If not found.

        """
        query = select(ServiceAccount).where(
            ServiceAccount.id == service_account_id,
        )
        result = await self.session.exec(query)
        service_account = result.one_or_none()

        if service_account is None:
            msg = f"Service account {service_account_id} not found"
            raise ServiceAccountNotFoundError(msg)

        return service_account

    async def list_service_accounts(
        self,
        limit: int = 20,
        cursor: str | None = None,
        sort: str | None = None,
        query_params_items: Iterable[tuple[str, str]] | None = None,
        *,
        include_total: bool = False,
        allowed_projects: AllowedProjectsResult | None = None,
    ) -> ServiceAccountListResponse:
        """List service accounts with filtering, sorting, and pagination."""
        response = await self.list_resources(
            model=ServiceAccount,
            response_type=ServiceAccountListResponse,
            limit=limit,
            cursor=cursor,
            sort=sort,
            query_params_items=query_params_items,
            include_total=include_total,
            allowed_projects=allowed_projects,
            special_field_handlers={"available_for_project": _filter_available_for_project},
        )
        project_ids = {r.project_id for r in response.resources if r.project_id is not None}
        project_infos = await self._resolve_project_infos(project_ids)
        for resource in response.resources:
            name = project_infos.get(resource.project_id) if resource.project_id is not None else None
            if name:
                resource.project_name = name
        response.max_lifetime_days = await get_runtime_settings().get_int(
            "service_accounts.credential_max_lifetime_days"
        )
        return response

    async def update_service_account(
        self,
        service_account_id: UUID,
        *,
        project_id: UUID | None = None,
        clear_project: bool = False,
        name: str | None = None,
        description: str | None = None,
    ) -> ServiceAccount:
        """Update a service account's name and/or description.

        Raises:
            ServiceAccountNotFoundError: If not found.
            ServiceAccountNameConflictError: If the new name conflicts.

        """
        service_account = await self.get_service_account(service_account_id)

        if clear_project and service_account.project_id is not None:
            msg = "project_id is immutable after creation"
            raise SafeValueError(msg)
        assert_project_id_unchanged(service_account.project_id, project_id)

        if name is not None:
            service_account.name = name
        if description is not None:
            service_account.description = description

        service_account.update_by_user(self.user.id)

        try:
            self.session.add(service_account)
            await self.session.flush()
            await self.session.commit()
        except IntegrityError as e:
            await self.session.rollback()
            if name is not None:
                raise ServiceAccountNameConflictError(name) from e
            raise

        await self.session.refresh(service_account)
        return service_account

    async def delete_service_account(self, service_account_id: UUID) -> None:
        """Hard-delete a service account and clean up linked resources.

        Deletes credentials, revokes non-builtin role assignments, then
        removes the service account row. The principals row is left intact
        to preserve created_by/updated_by FK integrity.

        Raises:
            ServiceAccountNotFoundError: If not found.

        """
        service_account = await self.get_service_account(service_account_id)
        sa_name = service_account.name

        # Delete all credentials for this SA
        await self.session.exec(
            sa_delete(ServiceAccountCredential).where(
                col(ServiceAccountCredential.service_account_id) == service_account_id
            )
        )

        # SAs never receive builtin assignments; filter is defensive
        await self.session.exec(
            sa_delete(RoleAssignment).where(
                col(RoleAssignment.principal_id) == service_account_id,
                col(RoleAssignment.is_builtin) == False,  # noqa: E712
            )
        )

        await self.session.delete(service_account)
        await self.session.commit()

        logger.info("Service account deleted", service_account_id=str(service_account_id), name=sa_name)

    async def disable_service_account(self, service_account_id: UUID) -> ServiceAccount:
        """Set a service account's status to disabled.

        Raises:
            ServiceAccountNotFoundError: If not found.

        """
        service_account = await self.get_service_account(service_account_id)

        # Core UPDATE bypasses before_flush — apply actor ContextVars first (AAP-83651).
        from syntara.core.database.session import apply_audit_context  # noqa: PLC0415

        await self.session.run_sync(apply_audit_context)
        await self.session.exec(
            update(ServiceAccount)
            .where(ServiceAccount.id == service_account_id)  # type: ignore[arg-type]
            .values(token_version=ServiceAccount.token_version + 1)
        )

        service_account.status = ServiceAccountStatus.DISABLED
        service_account.update_by_user(self.user.id)
        self.session.add(service_account)
        await self.session.flush()
        await self.session.commit()
        await self.session.refresh(service_account)

        logger.info("Service account disabled", service_account_id=str(service_account_id))
        return service_account

    async def enable_service_account(self, service_account_id: UUID) -> ServiceAccount:
        """Set a service account's status to active.

        Raises:
            ServiceAccountNotFoundError: If not found.

        """
        service_account = await self.get_service_account(service_account_id)
        service_account.status = ServiceAccountStatus.ACTIVE
        service_account.update_by_user(self.user.id)

        self.session.add(service_account)
        await self.session.flush()
        await self.session.commit()
        await self.session.refresh(service_account)

        logger.info("Service account enabled", service_account_id=str(service_account_id))
        return service_account
