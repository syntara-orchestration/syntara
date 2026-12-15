"""Auth domain database models."""

from syntara.auth.models.global_revocation_timestamp import GlobalRevocationTimestamp
from syntara.auth.models.oidc_flow_state import OIDCFlowState

__all__ = ["GlobalRevocationTimestamp", "OIDCFlowState"]
