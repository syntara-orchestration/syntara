"""Authorization policy evaluator backed by regopy."""

from __future__ import annotations

import copy
import sys
from pathlib import Path
from typing import Any, Protocol

import structlog

import syntara
from syntara.authz import _rego_runtime
from syntara.authz.condition_shapes import is_label_mapping

logger = structlog.stdlib.get_logger(__name__)

_RESULT_FIELDS = frozenset({"allow", "deny", "matched_policy", "denial_reason", "denied_by", "allowed_projects"})

_NOT_CONDITION_KEYS: dict[str, tuple[str, str]] = {
    "user_labels_not": ("user", "labels"),
    "resource_labels_not": ("resource", "labels"),
}

#: Conditions that make a statement unmatchable, so an allow-effect statement
#: whose conditions cannot be evaluated never grants access.
_UNMATCHABLE_CONDITIONS: dict[str, Any] = {"__not_condition_failed__": {"__impossible__": "__never__"}}

#: Input key the authorization engine sets (from
#: ``AuthzRequest.include_denying_statements``) when the caller needs the
#: denying statements echoed back in the result as ``_denied_by_policies``.
INCLUDE_DENIED_STATEMENTS_INPUT_KEY = "_include_denied_statements"


def _wants_denied_statements(authz_input: dict[str, Any]) -> bool:
    """Whether the engine flagged this input for denying-statement reporting."""
    return authz_input.get(INCLUDE_DENIED_STATEMENTS_INPUT_KEY) is True


def _has_not_conditions(policies: list[dict[str, Any]]) -> bool:
    """Check whether any policy needs ``*_not`` condition resolution.

    True when a policy carries a ``*_not`` condition key or conditions that
    are not an object; both are resolved per statement in
    :func:`_resolve_not_conditions`, failing closed.
    """
    for policy in policies:
        conditions = policy.get("conditions")
        if conditions is None or conditions == {}:
            continue
        if not isinstance(conditions, dict):
            return True
        if any(not_key in conditions for not_key in _NOT_CONDITION_KEYS):
            return True
    return False


def _fail_closed_for_statement(policy: dict[str, Any]) -> None:
    """Make a statement whose conditions cannot be evaluated fail closed.

    A deny-effect statement keeps applying (its conditions are dropped); an
    allow-effect statement is made unmatchable so it never grants access.
    Only this statement changes: the policies around it are evaluated as usual.
    """
    if policy.get("effect") == "allow":
        policy["conditions"] = copy.deepcopy(_UNMATCHABLE_CONDITIONS)
    else:
        policy["conditions"] = {}


def _resolve_not_conditions(authz_input: dict[str, Any]) -> dict[str, Any]:
    """Pre-evaluate ``*_not`` conditions in Python to work around regopy limitations.

    regopy's ``every`` block has a bug where ``not x == y`` always evaluates
    to ``true``, breaking negative label conditions.  This function checks
    each ``*_not`` condition against the actual input and either removes it
    (condition passes — no label matches) or marks the policy as unmatchable
    (condition fails — a label matches the excluded value).

    A condition value that is not an object of strings, and conditions that
    are not an object at all, cannot be evaluated: the statement then fails
    closed (see :func:`_fail_closed_for_statement`) instead of raising, so a
    stored statement with an unusable shape never breaks evaluation.
    """
    policies = authz_input.get("effective_policies")
    if not policies or not _has_not_conditions(policies):
        return authz_input

    result = copy.deepcopy(authz_input)

    for policy in result["effective_policies"]:
        conditions = policy.get("conditions")
        if conditions is None or conditions == {}:
            continue

        if not isinstance(conditions, dict):
            _fail_closed_for_statement(policy)
            continue

        for not_key, (input_section, label_field) in _NOT_CONDITION_KEYS.items():
            not_labels = conditions.pop(not_key, None)
            if not not_labels:
                continue

            if not is_label_mapping(not_labels):
                # The excluded labels cannot be read, so the statement's
                # condition cannot be evaluated: fail closed for it only.
                if policy.get("effect") == "allow":
                    conditions.update(copy.deepcopy(_UNMATCHABLE_CONDITIONS))
                continue

            actual_labels = result.get(input_section, {}).get(label_field, {})
            if any(actual_labels.get(k) == v for k, v in not_labels.items()):
                conditions.update(copy.deepcopy(_UNMATCHABLE_CONDITIONS))

    return result


_HEALTHCHECK_INPUT: dict[str, Any] = {
    "user": {"id": "healthcheck", "labels": {}, "metadata": {}},
    "action": "read",
    "resource": {"type": "healthcheck", "id": "", "project": "", "labels": {}, "metadata": {}},
    "groups": [],
    "effective_policies": [],
}


class AuthzEvaluator(Protocol):
    """Shared evaluator contract for authorization decisions."""

    def start(self) -> None:
        """Initialize any resources needed before the evaluator can run."""

    async def stop(self) -> None:
        """Release any evaluator resources during shutdown."""

    async def health(self) -> bool:
        """Return whether the evaluator is ready to answer queries."""

    def evaluate(self, authz_input: dict[str, Any]) -> dict[str, Any]:
        """Evaluate an authorization input document."""


def get_default_policy_path() -> Path:
    """Return the default bundled Rego policy path."""
    return Path(__file__).with_name("rego") / "authz.rego"


def evaluate_policy_input(authz_input: dict[str, Any], *, policy_path: Path | None = None) -> dict[str, Any]:
    """Evaluate a single authorization input with a temporary interpreter.

    This helper is used by tests so they exercise the same regopy-based
    normalization path as the runtime evaluator without requiring FastAPI app
    state or a long-lived interpreter instance.
    """
    module_path = policy_path or get_default_policy_path()
    resolved_input = _resolve_not_conditions(authz_input)
    raw = _rego_runtime.evaluate_once(module_path.name, module_path.read_text(encoding="utf-8"), resolved_input)
    return _normalize_raw(raw, include_denied_statements=_wants_denied_statements(authz_input))


# Native modules that claim the libstdc++ allocator bindings when loaded
# before librego_shared.so; both measured at ~69 KB leaked per evaluation.
_NATIVE_ALLOCATOR_CLAIMANTS = ("greenlet", "temporalio.bridge.temporal_sdk_bridge")


def _warn_if_import_order_regressed() -> None:
    """Log a tripwire warning when the regopy-first import guarantee is lost.

    ``syntara/__init__.py`` preloads regopy so its native allocator symbols
    bind before greenlet or temporalio's Rust bridge load.  If either still
    ended up first (preload removed, or an entrypoint that bypasses the
    ``syntara`` package), every rego evaluation leaks ~69 KB of native memory
    and the process will OOM under authz load.  See
    ``docs/standards/imports-and-modules.md`` ("Native import order: regopy
    loads first").
    """
    if "regopy" not in sys.modules:
        return
    modules = list(sys.modules)
    regopy_index = modules.index("regopy")
    offenders = [
        name for name in _NATIVE_ALLOCATOR_CLAIMANTS if name in sys.modules and modules.index(name) < regopy_index
    ]
    if offenders:
        logger.warning(
            "A native library was imported before regopy — every rego evaluation "
            "will leak ~69 KB of native memory and the backend will OOM under "
            "authz load. The preload in syntara/__init__.py should prevent this; "
            "see docs/standards/imports-and-modules.md ('Native import order').",
            imported_before_regopy=offenders,
            regopy_preload_error=getattr(syntara, "_REGOPY_PRELOAD_ERROR", None),
        )


class RegoEvaluator:
    """In-process authorization evaluator using regopy."""

    def __init__(self, policy_path: Path | None = None) -> None:
        """Configure the evaluator with the authz policy path."""
        self._policy_path = policy_path or get_default_policy_path()

    def start(self) -> None:
        """Load the Rego policy into the isolated runtime module."""
        _warn_if_import_order_regressed()
        path = self._policy_path
        _rego_runtime.init(path.name, path.read_text(encoding="utf-8"))
        logger.info("Authorization evaluator started", policy_path=str(path))

    async def stop(self) -> None:
        """Release the interpreter during shutdown."""
        _rego_runtime.shutdown()
        logger.info("Authorization evaluator stopped")

    async def health(self) -> bool:
        """Check the evaluator can answer a trivial decision query."""
        if not _rego_runtime.is_ready():
            return False
        try:
            self.evaluate(_HEALTHCHECK_INPUT)
        except Exception:
            logger.exception("Authorization evaluator healthcheck failed")
            return False
        return True

    def evaluate(self, authz_input: dict[str, Any]) -> dict[str, Any]:
        """Evaluate an authorization input against the loaded policy."""
        if not _rego_runtime.is_ready():
            msg = "Authorization evaluator not started"
            raise RuntimeError(msg)
        resolved_input = _resolve_not_conditions(authz_input)
        raw = _rego_runtime.evaluate(resolved_input)
        return _normalize_raw(raw, include_denied_statements=_wants_denied_statements(authz_input))


def _normalize_raw(raw_result: dict[str, Any], *, include_denied_statements: bool = False) -> dict[str, Any]:
    """Convert a raw Rego result dict into the public authz result shape."""
    matched_policies = sorted(raw_result.get("_matched_policies", []))
    denied_policies = sorted(raw_result.get("_denied_by_policies", []))

    normalized = {key: raw_result.get(key) for key in _RESULT_FIELDS if key in raw_result}
    if not normalized.get("matched_policy") and matched_policies:
        normalized["matched_policy"] = matched_policies[0]
    if not normalized.get("denied_by") and denied_policies:
        normalized["denied_by"] = denied_policies[0]
    if include_denied_statements:
        normalized["_denied_by_policies"] = denied_policies
    return normalized
