"""Audit metadata for resources that can carry Kafka message data or configuration."""

from syntara.audit.models.structured_data import AuditContextData

_IDENTITY_FIELDS = ("id", "created_at", "updated_at")

# A CRUD diff may omit the node or trigger type, so workflow tables use the
# same safe fields for every row. Full definitions and execution data remain
# available through their existing resource APIs.
CRUD_METADATA_FIELDS: dict[str, tuple[str, ...]] = {
    "EventSubscription": (
        *_IDENTITY_FIELDS,
        "workflow_id",
        "project_id",
        "published_version_id",
        "active_source_generation",
        "configuration_revision",
        "desired_enabled",
        "paused",
        "retired",
        "enabled_by",
    ),
    "EventSubscriptionSource": (*_IDENTITY_FIELDS, "subscription_id", "generation", "transport", "retired_at"),
    "WorkflowVersion": (*_IDENTITY_FIELDS, "workflow_id", "version", "schema_version", "created_by", "updated_by"),
    "Execution": (
        *_IDENTITY_FIELDS,
        "workflow_id",
        "workflow_version_id",
        "project_id",
        "trigger_type",
        "status",
        "mode",
        "completed_at",
        "created_by",
        "updated_by",
    ),
    "ActivityExecution": (
        *_IDENTITY_FIELDS,
        "execution_id",
        "activity_name",
        "node_type",
        "status",
        "started_at",
        "completed_at",
        "retry_count",
        "iteration",
    ),
}


def select_crud_metadata(data: AuditContextData) -> AuditContextData:
    """Restrict in-flight snapshots and changes generated with older metadata."""
    fields = data.model_extra or {}
    model_name = fields.get("model_name")
    if not isinstance(model_name, str) or model_name not in CRUD_METADATA_FIELDS:
        return data

    safe_fields = CRUD_METADATA_FIELDS[model_name]
    updates: dict[str, dict[str, object] | None] = {}
    for name in ("resource_data", "changes"):
        if name in fields:
            field = fields[name]
            updates[name] = (
                {key: value for key, value in field.items() if key in safe_fields} if isinstance(field, dict) else None
            )
    return data.model_copy(update=updates)
