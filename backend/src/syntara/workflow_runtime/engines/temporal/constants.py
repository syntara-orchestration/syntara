"""Workflow engine constants loaded from Pydantic settings.

Static infrastructure settings (URLs, UUIDs, cleanup timeouts) that are
not runtime-configurable. Activity timeouts and limits are runtime settings
in the Settings Catalog — see ``catalog.py``.
"""

from syntara.core.config.base import get_settings
from syntara.workflows.models.activity_execution import ActivityStatus

# Clear cached settings so re-imports pick up any environment changes
get_settings.cache_clear()

# Load settings once at module import time
_settings = get_settings()

# Agentic activity infrastructure
AGENT_ORCHESTRATOR_BASE_URL = str(_settings.agent_orchestrator_base_url)
APPROVALS_API_BASE_URL = str(_settings.approvals_api_base_url)
FORMS_API_BASE_URL = str(_settings.forms_api_base_url)

# Temporal start-to-close safety ceiling used as a fallback until per-type
# catalog lookup is wired in the engine. 30s is sufficient for condition and
# switch nodes, which complete in milliseconds. Converge, loop, and all
# executor nodes use _get_default_timeout() for type-appropriate defaults.
DEFAULT_ACTIVITY_TIMEOUT_SECONDS = 30

# Space-bounded phrase included in converge timeout reasons. Retry guards also
# require the expected node-specific prefix via ``is_converge_timeout_reason``.
CONVERGE_TIMEOUT_REASON_MARKER = " timed out after "


def is_converge_timeout_reason(failure_reason: str | None, node_id: str) -> bool:
    """Whether a failure reason starts with this node's converge-timeout message."""
    if not failure_reason:
        return False
    return failure_reason.startswith(f"Converge node {node_id}{CONVERGE_TIMEOUT_REASON_MARKER}")


# Temporal only delivers activity cancellation through heartbeats, and only to an
# activity that was scheduled with a heartbeat_timeout -- without one the server
# drops the beats and a cancelled workflow cannot interrupt a long-running
# activity. Internal activities beat on this interval; the schedule allows 3x
# that before Temporal declares the attempt dead. Ref: AAP-88614.
INTERNAL_ACTIVITY_HEARTBEAT_INTERVAL_SECONDS = 10.0
INTERNAL_ACTIVITY_HEARTBEAT_TIMEOUT_SECONDS = 30.0

# Key injected by the engine into each activity's input config so the activity
# can use the already-resolved timeout without re-querying the catalog.
# Must be popped by agentic_activity before forwarding config to the orchestrator.
ENGINE_TIMEOUT_SECONDS_KEY = "_engine_timeout_seconds"
ENGINE_MAX_OUTPUT_BYTES_KEY = "_engine_max_output_bytes"
DEFAULT_MAX_OUTPUT_BYTES = 1_048_576

# Temporal's server-side limit.blobSize.error (must match development-sql.yaml).
_TEMPORAL_BLOB_SIZE_ERROR = 2_097_152  # 2 MB
# 10% headroom covers JSON escaping expansion and protobuf envelope overhead.
TEMPORAL_PAYLOAD_MAX_BYTES = int(_TEMPORAL_BLOB_SIZE_ERROR * 0.9)

# Reserved key under which the parent workflow passes a value-scrubbed copy of the
# invocation input (for the node's display/persistence summary) through the setup
# activity params. The parent computes it where the run's secret values are in scope;
# the sync processor uses it in place of key-name-only scrubbing. The copy is already
# scrubbed, so this adds no raw secret to activity args or history. Defined here (not
# beside the setup activity) so the workflow can read it without importing the activity
# module into Temporal's sandbox.
SANITIZED_INPUT_MAPPING_KEY = "__sanitized_input_mapping__"

#: Source statuses a restored node may carry when replaying a failed run's
#: upstream state. Defined here rather than beside the replay activity because
#: the workflow mixin needs it too, and importing an activity module from inside
#: a workflow drags structlog into Temporal's sandbox, which rejects the
#: ``random`` access it performs at import time.
RESTORABLE_SOURCE_STATUSES = (
    ActivityStatus.COMPLETED,
    ActivityStatus.SKIPPED,
    ActivityStatus.FAILED,
)
