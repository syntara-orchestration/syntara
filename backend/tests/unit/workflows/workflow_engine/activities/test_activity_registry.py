"""Unit tests for the Temporal activity registries."""

from typing import ClassVar

from syntara.workflow_core.graph import _NODE_SETTINGS_CLASS
from syntara.workflow_core.models import NODE_OUTPUT_MODELS, ActivityName, NodeType
from syntara.workflow_runtime.engines.temporal.activities.registry import (
    ACTIVITY_REGISTRY,
    BACKGROUND_ACTIVITY_REGISTRY,
)
from syntara.workflows.seed_builtin import _BUILTIN_DEFINITIONS


class TestBackgroundActivityRegistry:
    """BACKGROUND_ACTIVITY_REGISTRY must contain exactly the minimal set needed by built-in workflows."""

    EXPECTED_ACTIVITIES: ClassVar[set[str]] = {
        "register_activity_monitoring",
        "fetch_workflow_runtime_settings",
        "manual_trigger",
        "scheduled_trigger",
        "execute_internal_activity",
    }

    def test_contains_exactly_expected_activities(self) -> None:
        assert set(BACKGROUND_ACTIVITY_REGISTRY.keys()) == self.EXPECTED_ACTIVITIES

    def test_is_strict_subset_of_main_registry(self) -> None:
        """Every background activity must also appear in the main registry."""
        assert BACKGROUND_ACTIVITY_REGISTRY.keys() <= ACTIVITY_REGISTRY.keys()

    def test_does_not_contain_user_executor_activities(self) -> None:
        """User-facing executor activities must not leak into the background registry."""
        user_activities = {
            "execute_agentic_activity",
            "execute_python_script_activity",
            "execute_bash_script_activity",
            "execute_http_request_activity",
        }
        assert BACKGROUND_ACTIVITY_REGISTRY.keys().isdisjoint(user_activities)

    def test_every_builtin_trigger_type_has_a_registered_background_activity(self) -> None:
        """Ensure all builtin trigger types have registered background activities.

        Missing activities cause workflows to fail with NotFoundError on every tick.
        """
        trigger_types = {
            trigger["type"] for workflow_dict in _BUILTIN_DEFINITIONS for trigger in workflow_dict["triggers"]
        }
        missing = trigger_types - BACKGROUND_ACTIVITY_REGISTRY.keys()
        assert not missing, (
            f"Builtin workflow trigger type(s) {missing} have no matching activity in "
            "BACKGROUND_ACTIVITY_REGISTRY — workflows using these triggers will fail."
        )

    def test_form_trigger_is_registered_only_in_main_registry(self) -> None:
        """Form triggers are user-authored and must not be registered for built-in workflows."""
        assert ActivityName.FORM_TRIGGER.value == "form_trigger"
        assert NodeType.FORM_TRIGGER.value == "form_trigger"
        assert ActivityName.FORM_TRIGGER in ACTIVITY_REGISTRY
        assert ActivityName.FORM_TRIGGER not in BACKGROUND_ACTIVITY_REGISTRY
        assert NodeType.FORM_TRIGGER not in _NODE_SETTINGS_CLASS
        assert NodeType.FORM_TRIGGER not in NODE_OUTPUT_MODELS


class TestSubworkflowTriggerRegistration:
    """The child-side subworkflow trigger activity belongs to the main worker only."""

    def test_in_main_registry(self) -> None:
        assert "subworkflow_trigger" in ACTIVITY_REGISTRY

    def test_not_in_background_registry(self) -> None:
        # subworkflow_trigger is user-authored workflow ingress on the main queue,
        # not a built-in system workflow, so it must stay out of the background set.
        assert "subworkflow_trigger" not in BACKGROUND_ACTIVITY_REGISTRY
