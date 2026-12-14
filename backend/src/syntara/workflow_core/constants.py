"""Constants shared by workflow definitions, API services, and runtimes."""

from syntara.workflow_core.aap_types import AAPJobTerminalStatus

AGENT_EXECUTION_TIMEOUT_SECONDS = 3600
AAP_JOB_TERMINAL_STATUSES = {status.lower() for status in AAPJobTerminalStatus}

# Managed credential type that stores a single secret for extra_vars bindings.
# Defined here (rather than in credentials.preseed) so workflow-runtime code can
# use the names from inside the Temporal sandbox without importing the
# database-backed preseed module.
SECRET_VALUE_CREDENTIAL_TYPE_NAME = "Secret Value"  # noqa: S105 - identifier, not a secret
SECRET_VALUE_INJECTOR_KEY = "secret_value"  # noqa: S105 - identifier, not a secret
