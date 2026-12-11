"""Workflow SQLModel for workflow definitions and metadata.

This module provides the Workflow table model and API request/response schemas following
SQLModel Pattern 1 (separate models with table=False for API operations).
"""

from datetime import datetime
from typing import TYPE_CHECKING, Annotated, Any, ClassVar
from uuid import UUID

from pydantic import ConfigDict
from sqlalchemy import UniqueConstraint
from sqlmodel import CheckConstraint, Field, Index, Relationship, SQLModel, text

from syntara.core.constants import FieldLimits
from syntara.core.jsonb_limits import LabelsField, OptionalLabelsField, WorkflowDefinitionValidator
from syntara.core.models.base.named import NamedResource
from syntara.core.models.base.user_owned import UserOwnedResource
from syntara.core.models.pagination import ResourcesResponse
from syntara.core.models.user_reference import UserReference, UserReferenceFieldsMixin
from syntara.workflows.models.validation_finding import ValidationResult
from syntara.workflows.models.workflow_definition import WorkflowDefinition

if TYPE_CHECKING:
    from syntara.workflows.models.execution import Execution
    from syntara.workflows.models.workflow_version import WorkflowVersion, WorkflowVersionRead


class Workflow(NamedResource, UserOwnedResource, table=True):
    """Workflow model representing complete automation processes.

    Uses hard deletes per the "Hard Deletes Only" decision record.

    Attributes:
        id: Primary key UUID (from BaseResource)
        name: Human-readable workflow name (from NamedResource, unique per project)
        description: Optional workflow description (from NamedResource)
        labels: JSONB key-value labels for categorization (from BaseResource)
        created_at: Timestamp of workflow creation (from BaseResource)
        updated_at: Timestamp of last update (from BaseResource)
        created_by: UUID of user who created this workflow (from UserOwnedResource)
        updated_by: UUID of user who last updated this workflow (from UserOwnedResource)
        current_version: Current active version number
        is_enabled: Whether workflow is enabled for execution

    Relationships:
        versions: All versions of this workflow (CASCADE on delete)
        executions: All executions of this workflow (CASCADE on delete)

    """

    FIELD_SCHEMA_EXTRAS: ClassVar[dict[str, dict[str, Any]]] = {
        **NamedResource.FIELD_SCHEMA_EXTRAS,
        **UserOwnedResource.FIELD_SCHEMA_EXTRAS,
    }

    __tablename__ = "workflows"

    __filterable_fields__: ClassVar[list[str]] = list(
        dict.fromkeys(
            [
                *NamedResource.__filterable_fields__,
                *UserOwnedResource.__filterable_fields__,
                "is_builtin",
                "is_enabled",
                "has_validation_issues",
                "published_version_id",
                "project_id",
            ]
        )
    )

    __sortable_fields__: ClassVar[list[str]] = list(
        dict.fromkeys(
            [
                *NamedResource.__sortable_fields__,
                *UserOwnedResource.__sortable_fields__,
                "is_enabled",
            ]
        )
    )

    # Workflow-specific fields
    current_version: int = Field(
        default=1,
        description="Current active version number",
        index=True,
    )

    is_enabled: bool = Field(
        default=False,
        description="Derived field: True when a version is published. Managed by publish/unpublish.",
        index=True,
    )

    published_version_id: UUID | None = Field(
        default=None,
        foreign_key="workflow_versions.id",
        description="FK to the currently published workflow version",
        index=True,
    )

    is_builtin: bool = Field(
        default=False,
        description="Whether this is a built-in workflow",
        index=True,
        sa_column_kwargs={"server_default": text("false")},
    )

    has_validation_issues: bool = Field(
        default=False,
        description="True when the current draft has validation errors or warnings",
        sa_column_kwargs={"server_default": text("false")},
    )

    project_id: UUID = Field(
        foreign_key="projects.id",
        description="Project namespace for resource isolation",
        index=True,
    )

    # Relationships — DB handles CASCADE on delete; passive_deletes tells ORM not to null FKs
    versions: list["WorkflowVersion"] = Relationship(
        back_populates="workflow",
        cascade_delete=True,
        sa_relationship_kwargs={"foreign_keys": "WorkflowVersion.workflow_id", "passive_deletes": True},
    )

    executions: list["Execution"] = Relationship(
        back_populates="workflow",
        cascade_delete=True,
        sa_relationship_kwargs={"passive_deletes": True},
    )

    __table_args__ = (
        Index("ix_workflows_created_by_enabled", "created_by", "is_enabled"),
        Index(
            "ix_workflows_labels",
            "labels",
            postgresql_using="gin",
        ),
        UniqueConstraint("name", "project_id", name="uq_workflows_name_project"),
        CheckConstraint(
            "(published_version_id IS NULL) = (NOT is_enabled)",
            name="ck_workflows_is_enabled_published_version_id",
        ),
    )

    def __repr__(self) -> str:
        """Return string representation of Workflow.

        Returns:
            String representation

        """
        return f"<Workflow(id={self.id}, name={self.name}, version={self.current_version})>"

    def increment_version(self) -> int:
        """Increment current version and return new version number.

        Returns:
            New version number

        """
        self.current_version += 1
        return self.current_version


# ============================================================================
# API Request/Response Schemas (Pattern 1: Separate models with table=False)
# ============================================================================


class WorkflowBase(SQLModel):
    """Base schema with shared workflow fields (used for inheritance)."""

    name: str = Field(..., min_length=1, max_length=255, description="Workflow name")
    description: str | None = Field(
        None, max_length=FieldLimits.DESCRIPTION_MAX_LENGTH, description="Workflow description"
    )
    labels: LabelsField = Field(default_factory=dict, description="Workflow labels")


class WorkflowCreate(WorkflowBase):
    """Schema for creating a new workflow (POST /workflows).

    Excludes auto-generated fields: id, created_at, updated_at, created_by (set by backend).
    Pydantic tries to parse workflow_definition as WorkflowDefinition first;
    on failure, the raw dict falls through to the service-level validator.
    """

    workflow_definition: Annotated[WorkflowDefinition | dict[str, Any], WorkflowDefinitionValidator] = Field(
        ..., description="Workflow definition object"
    )
    project_id: UUID = Field(..., description="Project to assign workflow to")
    is_import: bool = Field(
        default=False,
        description="When true, unavailable LLM models are cleared with warnings "
        "instead of rejecting the request, and webhook/EDA authorized service accounts "
        "that are missing in the target project are removed from the definition "
        "and not bound. Use when importing workflows from other instances.",
    )


class WorkflowUpdate(SQLModel):
    """Schema for updating workflow (PATCH /workflows/{id}).

    All fields are optional for partial updates.
    Supports metadata updates and workflow definition updates (creates new version).
    Pydantic tries to parse workflow_definition as WorkflowDefinition first;
    on failure, the raw dict falls through to the service-level validator.
    """

    project_id: UUID | None = Field(
        None, description="Project ID (immutable after creation; rejected if different from stored value)"
    )
    name: str | None = Field(None, min_length=1, max_length=255, description="Update workflow name")
    description: str | None = Field(
        None, max_length=FieldLimits.DESCRIPTION_MAX_LENGTH, description="Update workflow description"
    )
    labels: OptionalLabelsField = Field(None, description="Update workflow labels")
    workflow_definition: Annotated[WorkflowDefinition | dict[str, Any] | None, WorkflowDefinitionValidator] = Field(
        None, description="New workflow definition (auto-creates version)"
    )
    change_description: str | None = Field(None, description="Description of changes for version history")
    expected_version: int | None = Field(
        None,
        description="Version the client was editing. If the server's current_version is higher, returns 409 Conflict.",
    )


class WorkflowRead(UserReferenceFieldsMixin, WorkflowBase):
    """Schema for workflow response (GET /workflows/{id}).

    Includes all fields from the database table model.
    """

    model_config: ClassVar[ConfigDict] = ConfigDict(from_attributes=True)  # type: ignore[assignment]

    id: UUID
    current_version: int
    is_builtin: bool = False
    is_enabled: bool
    has_validation_issues: bool = False
    validation_result: ValidationResult | None = Field(
        default=None,
        description=(
            "Validation findings from the last save operation. "
            "Only included in create/update responses; use has_validation_issues for the durable indicator."
        ),
    )
    published_version_id: UUID | None = None
    published_version_number: int | None = None
    created_by: UserReference | UUID | str | None = Field(default=None, description="User who created the workflow")
    updated_by: UserReference | UUID | str | None = Field(
        default=None, description="User who last modified the workflow"
    )
    project_id: UUID
    created_at: datetime
    updated_at: datetime


class WorkflowReadWithVersion(WorkflowRead):
    """Schema for workflow response with current version details.

    Used when retrieving a single workflow to include the active workflow definition.
    """

    version: "WorkflowVersionRead" = Field(..., description="Current active version details")


class PublishWorkflowVersionResponse(WorkflowReadWithVersion):
    """Publish endpoint response — extends WorkflowReadWithVersion with a warning field."""

    warning: str = Field(
        default="",
        description="Non-fatal warning from the publish operation",
    )


# ============================================================================
# List Response
# ============================================================================


class WorkflowListResponse(ResourcesResponse[WorkflowRead]):
    """Paginated list response for workflows."""


class WorkflowUsedByRow(WorkflowRead):
    """A referencing published parent row for the Used-By table.

    Extends the shared ``WorkflowRead`` with the published version's saved name and publication
    timestamp. These are only meaningful for the Used-By "Published version" column, so they are
    kept off the shared ``WorkflowRead`` contract (GET / publish / restore) and defined on this
    dedicated row model, mirroring ``WorkflowInvocationSchemaRead``.
    """

    published_version_name: str | None = None
    published_version_published_at: datetime | None = None


class WorkflowUsedByResponse(SQLModel):
    """Used-By response: the published parents that reference a given workflow.

    ``resources`` is the RBAC-filtered page of referencing parents the requester may view, paged by
    ``next``/``prev``. ``referencing_parent_count`` is a domain value -- not a pagination total --
    giving the number of distinct published parents across all projects, counted regardless of the
    requester's visibility, so the Used-By badge reflects true impact even when some parents sit in
    projects the caller cannot see. The page envelope's ``total``/``include_total`` are deliberately
    omitted here: the visible page is already bounded by ``limit`` and the meaningful count is the
    cross-project domain value above.
    """

    resources: list[WorkflowUsedByRow] = Field(
        description="Page of referencing published parents the caller may view.",
        max_length=FieldLimits.MAX_ITEMS_PER_PAGE,
    )
    next: str | None = Field(default=None, description="Cursor for the next page of referencing parents.")
    prev: str | None = Field(default=None, description="Cursor for the previous page of referencing parents.")
    referencing_parent_count: int = Field(
        ge=0,
        description=(
            "Distinct published parent workflows that reference this workflow, counted across all "
            "projects regardless of the requester's visibility. A domain value, not a pagination total."
        ),
    )
    visible_parent_count: int = Field(
        ge=0,
        description=(
            "Distinct referencing published parents the requester may view, i.e. "
            "referencing_parent_count restricted to the caller's visible projects. This is the "
            "pagination total shown to the user; it is at most referencing_parent_count."
        ),
    )

    model_config: ClassVar[ConfigDict] = ConfigDict(  # type: ignore[assignment]
        json_schema_extra={
            "examples": [
                {"resources": [], "next": None, "prev": None, "referencing_parent_count": 3, "visible_parent_count": 2},
            ]
        },
    )


class WorkflowUsedByCount(SQLModel):
    """Used-By count for a single workflow, returned by the batch counts endpoint."""

    workflow_id: UUID
    referencing_parent_count: int = Field(
        ge=0,
        description=(
            "Distinct published parent workflows that reference this workflow, across all projects, "
            "regardless of the requester's visibility."
        ),
    )


class WorkflowUsedByCountsResponse(SQLModel):
    """Batch Used-By totals for a set of workflows.

    Totals are counted across all projects (matching the Used-By badge). Only workflows the
    caller may read are included; others are omitted so the endpoint cannot probe counts for
    workflows outside the caller's visibility.
    """

    counts: list[WorkflowUsedByCount] = Field(default_factory=list)
