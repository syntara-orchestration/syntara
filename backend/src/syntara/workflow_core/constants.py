"""Constants shared by workflow definitions, API services, and runtimes."""

from syntara.workflow_core.aap_types import AAPJobTerminalStatus

AGENT_EXECUTION_TIMEOUT_SECONDS = 3600
AAP_JOB_TERMINAL_STATUSES = {status.lower() for status in AAPJobTerminalStatus}

# History parsing recognizes canonical and legacy loop suffixes in activity IDs.
TEMPORAL_ACTIVITY_LOOP_SUFFIX_PATTERN = r"(?:_iter_|#iter-)\d+"
# Reserve the canonical suffix in canvas node IDs so history sync can recover
# the original node ID and iteration path without ambiguity.
CANVAS_NODE_ID_LOOP_SUFFIX_PATTERN = r"_iter_\d+"
