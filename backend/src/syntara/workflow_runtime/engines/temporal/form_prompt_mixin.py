"""Mixin encapsulating form_prompt node orchestration logic.

Provides form prompt creation, response handling, timeout expiration,
cancellation cleanup, and previous-step context building.
"""

import asyncio
from collections.abc import Callable
from datetime import timedelta
from typing import Any, ClassVar, cast

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError
from temporalio.exceptions import TimeoutError as TemporalTimeoutError

with workflow.unsafe.imports_passed_through():
    from syntara.core.constants import FieldLimits
    from syntara.core.exceptions import SafeValueError
    from syntara.forms.exceptions import FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE
    from syntara.forms.validators.options import resolve_dynamic_options
    from syntara.workflow_core.models import (
        ActivityName,
        ActivityTerminalStatus,
        FormPromptOutput,
        NodeType,
    )
    from syntara.workflow_runtime.engines.models.form_prompt import FormPromptActivityInput
    from syntara.workflow_runtime.engines.temporal.activities.form_prompt_activity import (
        fail_detached_form_prompt_activity,
    )
    from syntara.workflow_runtime.engines.temporal.activities.output_mapping import apply_output_mapping
    from syntara.workflow_runtime.engines.temporal.constants import DEFAULT_ACTIVITY_TIMEOUT_SECONDS
    from syntara.workflow_runtime.engines.temporal.node_settings_resolver import (
        resolve_form_prompt_response_window,
        resolve_retry_policy,
    )

from syntara.workflow_core.graph import ActivityNode, WorkflowGraph
from syntara.workflow_core.utils.namespace_resolver import NamespaceResolver
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import (
    form_prompt_temporal_activity_id,
    loop_index_chain,
)
from syntara.workflow_runtime.engines.temporal.utils.resolved_prompt_text import process_prompt_field

_FORM_PROMPT_MESSAGE_MAX_LENGTH = FieldLimits.DESCRIPTION_MAX_LENGTH


def _validate_responder_names(value: object, *, field_name: str) -> list[str]:
    """Validate resolved responder values before passing them to the ID resolver.

    Workflow definitions validate responder arrays as strings when saved, but template
    substitution can replace a string entry with a non-string value at runtime. This keeps
    malformed resolved values from reaching the resolver without changing authored names.
    """
    if value is None:
        return []
    if not isinstance(value, list):
        msg = f"Form prompt '{field_name}' must be a list of names"
        raise SafeValueError(msg)

    names: list[str] = []
    for name in value:
        if not isinstance(name, str):
            msg = f"Form prompt '{field_name}' entries must be strings"
            raise SafeValueError(msg)
        names.append(name)

    return names


class WorkflowFormPromptMixin:
    """Mixin encapsulating form_prompt node orchestration logic.

    Provides form prompt creation, response-based routing,
    timeout expiration, and previous-step context building.

    State attributes are declared as type annotations for mypy;
    initialization remains in ``OrchestratorWorkflow._initialize_state``.
    """

    execution_id: str
    _project_id: str
    resolver: NamespaceResolver
    _runtime_settings: dict[str, Any]
    skipped_nodes: set[str]
    loop_body_map: dict[str, str]
    node_control_data: dict[str, dict[str, Any]]
    _detached_nodes: set[str]
    _TEMPORAL_MARGIN: ClassVar[int]

    # Provided by OrchestratorWorkflow; declared here for mypy only
    _scrub_data: Callable[[dict[str, Any]], dict[str, Any]]

    def _form_prompt_activity_id(self, node_id: str) -> str:
        """Return the Temporal activity ID for this form prompt node (loop-index suffixed inside loops)."""
        return form_prompt_temporal_activity_id(node_id, self.loop_body_map, self.node_control_data)

    async def _expire_form_prompts(self, node_id: str | None, activity_id: str) -> None:
        """Best-effort expire pending form prompts.

        node_id=None expires every pending prompt for the execution;
        a specific node_id scopes the expiry to that node only.
        """
        try:
            await workflow.execute_activity(
                ActivityName.EXPIRE_FORM_PROMPT,
                args=[self.execution_id, node_id],
                activity_id=activity_id,
                start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
                retry_policy=RetryPolicy(maximum_attempts=1),
            )
        except Exception:  # noqa: BLE001
            workflow.logger.warning(
                "Failed to expire form prompts (best-effort): node_id=%s",
                node_id,
            )

    async def _expire_form_prompt_requests(self, node_id: str) -> None:
        """Expire pending form prompts for a timed-out form_prompt node."""
        activity_id = form_prompt_temporal_activity_id(node_id, self.loop_body_map, self.node_control_data)
        await self._expire_form_prompts(node_id, activity_id=f"__internal__expire_form_prompt_{activity_id}")

    async def _maybe_expire_form_prompt(
        self,
        node_id: str,
        node: "ActivityNode",
        error: Exception,
    ) -> None:
        """Expire pending form prompts if a form_prompt node timed out."""
        if (
            node.type == NodeType.FORM_PROMPT
            and isinstance(error, ActivityError)
            and isinstance(error.cause, TemporalTimeoutError)
        ):
            await self._expire_form_prompt_requests(node_id)

    async def _expire_remaining_form_prompts(self, graph: "WorkflowGraph") -> None:
        """Expire all detached form prompts when workflow completes.

        Called when the workflow reaches a terminal state while some form_prompt
        nodes are still pending (e.g., converge with strategy=any where one branch
        completes and the other is abandoned).
        """
        if not self._detached_nodes:
            return

        # Batch expire all pending prompts for this execution
        activity_id = "__internal__expire_remaining_form_prompts"
        await self._expire_form_prompts(node_id=None, activity_id=activity_id)

        # Fail the Temporal activities for each detached node
        for node_id in self._detached_nodes:
            node = graph.get_node(node_id)
            if node.type == NodeType.FORM_PROMPT:
                await self._fail_detached_form_prompt_activity(node_id)

    async def _fail_detached_form_prompt_activity(self, node_id: str) -> None:
        """Fail the async-completion FORM_PROMPT activity for a detached node.

        Resolves the dangling Temporal activity so it doesn't keep waiting forever.
        """
        activity_id = form_prompt_temporal_activity_id(node_id, self.loop_body_map, self.node_control_data)
        try:
            await workflow.execute_local_activity(
                fail_detached_form_prompt_activity,
                args=[workflow.info().workflow_id, workflow.info().run_id, activity_id],
                activity_id=f"__internal__fail_detached_form_prompt_{activity_id}",
                start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
                retry_policy=RetryPolicy(maximum_attempts=1),
            )
        except Exception:  # noqa: BLE001
            workflow.logger.warning(
                "Failed to fail detached form prompt activity (best-effort): node_id=%s",
                node_id,
            )

    async def _cancel_form_prompts(self) -> None:
        """Cancel all pending form prompts when the workflow is cancelled."""
        try:
            await asyncio.shield(
                workflow.execute_activity(
                    ActivityName.CANCEL_FORM_PROMPT,
                    args=[self.execution_id],
                    activity_id="__internal__cancel_form_prompts",
                    start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
                    retry_policy=RetryPolicy(maximum_attempts=1),
                )
            )
        except Exception:  # noqa: BLE001
            workflow.logger.warning("Failed to cancel form prompts (best-effort)")

    async def _prepare_form_prompt_input(
        self,
        node: "ActivityNode",
        graph: "WorkflowGraph",
        resolved_parameters: dict[str, Any],
    ) -> FormPromptActivityInput:
        """Build the named, typed payload for the Form Prompt activity."""
        # Runtime backstop for the static save-time validator: a form prompt with
        # nothing wired to "submitted" has no destination for a response.
        if not graph.get_next_activities_by_port(node.id, "submitted"):
            msg = (
                f"Form prompt node '{node.id}' has no submitted successor. "
                "Form prompt nodes require at least one successor on the 'submitted' output."
            )
            raise SafeValueError(msg)

        # Workflow expression resolution has already substituted each dynamic
        # options expression with the upstream value. Materialize a snapshot so
        # the prompt and its submission validator use the same option list.
        form_definition = resolve_dynamic_options(resolved_parameters.get("form_definition", {}))

        name = node.name or f"Form prompt for {node.id}"

        # Snapshot authored intent from the node before template substitution can
        # turn a configured responder list into an empty resolved list.
        authored_responder_users = node.parameters.get("responder_users")
        authored_responder_groups = node.parameters.get("responder_groups")
        responders_configured = bool(authored_responder_users or authored_responder_groups)
        responder_users = _validate_responder_names(
            resolved_parameters.get("responder_users"),
            field_name="responder_users",
        )
        responder_groups = _validate_responder_names(
            resolved_parameters.get("responder_groups"),
            field_name="responder_groups",
        )

        # Resolve responders (reuse the approver resolution activity - it's generic)
        resolution_result = await workflow.execute_activity(
            ActivityName.APPROVER_RESOLUTION,
            args=[responder_users, responder_groups],
            start_to_close_timeout=timedelta(seconds=DEFAULT_ACTIVITY_TIMEOUT_SECONDS),
            retry_policy=RetryPolicy(maximum_attempts=3),
        )
        responder_user_ids = resolution_result.get("user_ids") or []
        responder_group_ids = resolution_result.get("group_ids") or []

        if responders_configured and not responder_user_ids and not responder_group_ids:
            workflow.logger.warning(
                "Form prompt node failed because no configured responders resolved",
                extra={
                    "node_id": node.id,
                    "responder_users": authored_responder_users,
                    "responder_groups": authored_responder_groups,
                },
            )
            raise SafeValueError(FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE)

        # Compute timeout_at
        response_window = resolve_form_prompt_response_window(node, self._runtime_settings)
        timeout_at = (workflow.now() + timedelta(seconds=response_window)).isoformat()

        # Process message field
        message_text = process_prompt_field(
            resolved_parameters,
            field_name="message",
            max_length=_FORM_PROMPT_MESSAGE_MAX_LENGTH,
            scrub_data=self._scrub_data,
        )

        # Get presentation fields
        submit_label = resolved_parameters.get("submit_label")
        success_message = resolved_parameters.get("success_message")

        return {
            "execution_id": self.execution_id,
            "prompt_node_id": node.id,
            "name": name,
            "form_definition": form_definition,
            "timeout_at": timeout_at,
            "responder_user_ids": responder_user_ids,
            "responder_group_ids": responder_group_ids,
            "responders_configured": responders_configured,
            "project_id": self._project_id,
            "loop_iteration_path": loop_index_chain(node.id, self.loop_body_map, self.node_control_data),
            "temporal_activity_id": form_prompt_temporal_activity_id(
                node.id,
                self.loop_body_map,
                self.node_control_data,
            ),
            "message": message_text,
            "submit_label": submit_label,
            "success_message": success_message,
        }

    async def _execute_form_prompt_node(
        self,
        node: ActivityNode,
        graph: WorkflowGraph,
        resolved_parameters: dict[str, Any],
    ) -> dict[str, Any]:
        """Execute a form_prompt node and build the resultSchema output.

        Suspends via Temporal async completion until an external response is
        received or the response window expires.

        On timeout, the ActivityError propagates to the orchestrator which handles
        continue_on_failure routing. If COF is enabled, the orchestrator expires
        the prompt and routes to the "fallback" port.
        """
        node_id = node.id
        prompt_activity_id = form_prompt_temporal_activity_id(node_id, self.loop_body_map, self.node_control_data)
        activity_input = await self._prepare_form_prompt_input(node, graph, resolved_parameters)
        window = resolve_form_prompt_response_window(node, self._runtime_settings)

        result = cast(
            "dict[str, Any]",
            await workflow.execute_activity(
                ActivityName.FORM_PROMPT,
                arg=activity_input,
                activity_id=prompt_activity_id,
                start_to_close_timeout=timedelta(seconds=window + self._TEMPORAL_MARGIN),
                retry_policy=resolve_retry_policy(node, self._runtime_settings),
            ),
        )

        # Success path: signal was received
        raw = result.get("output", {})
        outcome = raw.get("outcome") if isinstance(raw, dict) else None

        # Build FormPromptOutput
        response_data = raw.get("response_data")
        responded_by = raw.get("responded_by")
        responded_at = raw.get("responded_at")
        prompt_id = raw.get("prompt_id")

        form_prompt_output = FormPromptOutput(
            status=ActivityTerminalStatus.COMPLETED,
            outcome=outcome,
            response_data=response_data,
            responded_by=responded_by,
            responded_at=responded_at,
            prompt_id=prompt_id,
        )

        output = apply_output_mapping(
            form_prompt_output.model_dump(exclude_none=True),
            node.outputs,
        )

        # Determine routing based on outcome
        if outcome == "submitted":
            next_port = "submitted"
        else:
            # Invalid outcome - only "submitted" can arrive via signal
            msg = f"Invalid form prompt outcome: {outcome!r}. Expected 'submitted'."
            raise ApplicationError(msg, {"output": output}, type="InvalidFormPromptOutcomeError", non_retryable=True)

        return {"output": output, "control": {"next_port": next_port}}
