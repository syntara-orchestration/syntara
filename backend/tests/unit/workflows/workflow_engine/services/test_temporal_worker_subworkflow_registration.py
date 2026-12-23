"""D6: the sub-workflow setup activity and its fatal authz evaluator register on the main worker only.

The reduced-surface background worker does not acquire them.
"""

from __future__ import annotations

from syntara.workflow_runtime.engines.temporal.activities.registry import (
    ACTIVITY_REGISTRY,
    BACKGROUND_ACTIVITY_REGISTRY,
)
from syntara.workflow_runtime.engines.temporal.services.temporal_worker import TemporalWorkerService


def _svc(**kwargs: object) -> TemporalWorkerService:
    return TemporalWorkerService(temporal_address="addr", namespace="ns", task_queue="tq", **kwargs)  # type: ignore[arg-type]


def test_main_worker_enables_sub_workflow_setup() -> None:
    assert _svc()._enable_sub_workflow_setup is True
    assert _svc(activity_registry=ACTIVITY_REGISTRY)._enable_sub_workflow_setup is True


def test_background_worker_disables_sub_workflow_setup() -> None:
    assert _svc(activity_registry=BACKGROUND_ACTIVITY_REGISTRY)._enable_sub_workflow_setup is False
