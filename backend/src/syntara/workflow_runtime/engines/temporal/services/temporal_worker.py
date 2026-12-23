"""Temporal worker service for workflow execution.

This module provides the Temporal worker that executes workflows and activities.
The worker connects to the Temporal server and processes tasks from configured queues.
"""

import asyncio
import types
from collections.abc import Callable
from functools import lru_cache
from typing import TYPE_CHECKING, Any, Self

import structlog
from temporalio.client import Client
from temporalio.converter import DataConverter
from temporalio.worker import Worker

from syntara.authz.evaluator import RegoEvaluator
from syntara.core.config.base import get_encryption_key, get_settings, validate_execution_plane_settings
from syntara.core.database.session import AsyncSessionLocal
from syntara.core.lib.encryption import key_from_string
from syntara.core.tls.temporal import build_temporal_tls_config
from syntara.execution_plane.integration_sync import get_cluster_reconciliation_worker
from syntara.execution_plane.reconciliation import get_cancellation_reconciliation_worker
from syntara.telemetry.client import flush_telemetry, initialize_telemetry
from syntara.workflow_core.models import ActivityName
from syntara.workflow_runtime.engines.temporal.activities.registry import ACTIVITY_REGISTRY
from syntara.workflow_runtime.engines.temporal.client_interceptor import WorkflowAuthClientInterceptor
from syntara.workflow_runtime.engines.temporal.codecs.credential_codec import CredentialPayloadCodec
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from syntara.workflow_runtime.engines.temporal.interceptors.auth_interceptor import WorkflowAuthInterceptor
from syntara.workflow_runtime.engines.temporal.interceptors.credential_output_interceptor import (
    CredentialOutputInterceptor,
)
from syntara.workflow_runtime.engines.temporal.interceptors.monitoring_interceptor import MonitoringWorkflowInterceptor
from syntara.workflow_runtime.engines.temporal.scheduled_launcher import (
    ScheduledExecutionLauncher,
    ScheduledWorkflowLauncher,
)
from syntara.workflow_runtime.engines.temporal.services.activity_sync_registry import set_activity_sync_service
from syntara.workflow_runtime.engines.temporal.services.activity_sync_service import ActivitySyncService
from syntara.workflow_runtime.engines.temporal.workflow_auth import init_signing_key
from syntara.workflows.services.activity_update_publisher import ActivityUpdatePublisher

if TYPE_CHECKING:
    from syntara.core.workers.periodic import PeriodicWorker

logger = structlog.stdlib.get_logger(__name__)


async def _start_worker_authz_evaluator() -> RegoEvaluator:
    """Load the worker process's own Rego policy, failing closed if unhealthy.

    The Temporal worker runs separately from the API, so it initializes its own
    authorization evaluator. A failed healthcheck raises, preventing the worker
    from accepting authorization-dependent activities without a working policy
    engine.
    """
    evaluator = RegoEvaluator()
    evaluator.start()
    if not await evaluator.health():
        msg = "Authorization evaluator failed startup healthcheck"
        raise RuntimeError(msg)
    return evaluator


class TemporalWorkerService:
    """Service for managing Temporal worker lifecycle."""

    def __init__(
        self,
        temporal_address: str,
        namespace: str,
        task_queue: str,
        activity_registry: dict[ActivityName, Callable[..., Any]] = ACTIVITY_REGISTRY,
        max_cached_workflows: int = 20,
        max_concurrent_workflow_tasks: int = 50,
        max_concurrent_activities: int = 50,
    ) -> None:
        """Initialize Temporal worker service.

        Note:
            For most use cases, use start_worker() factory function instead,
            which provides sensible defaults for temporal_address, namespace, and task_queue.

        Args:
            temporal_address: Temporal server address (host:port)
            namespace: Temporal namespace to use
            task_queue: Task queue name for this worker
            activity_registry: Activity registry to use. Defaults to the full ACTIVITY_REGISTRY.
                Pass BACKGROUND_ACTIVITY_REGISTRY for the background queue worker.
            max_cached_workflows: Maximum workflow states cached in memory for replay.
            max_concurrent_workflow_tasks: Maximum concurrent workflow task executions.
            max_concurrent_activities: Maximum concurrent activity executions. When the limit is
                reached, new activity tasks queue in Temporal and wait for a slot. Standard
                Temporal queuing behavior — no failures, just backpressure.

        """
        self.temporal_address = temporal_address
        self.namespace = namespace
        self._activity_registry = activity_registry
        # The sub-workflow setup activity is user-facing and requires a fatally-gated
        # authz evaluator (a policy-load failure crashes the worker). Register both
        # only on the full (main) worker. The background worker runs a reduced
        # registry for a smaller attack surface and performs no authorization, so it
        # must not acquire a user-facing activity or a fatal policy-load dependency.
        self._enable_sub_workflow_setup = activity_registry is ACTIVITY_REGISTRY
        self.task_queue = task_queue
        self.max_cached_workflows = max_cached_workflows
        self.max_concurrent_workflow_tasks = max_concurrent_workflow_tasks
        self.max_concurrent_activities = max_concurrent_activities
        concurrency = self._build_concurrency_config()
        logger.info("worker_concurrency_configured", **concurrency)
        workflow_thread_pool = self.max_concurrent_workflow_tasks
        activity_thread_pool = self.max_concurrent_activities
        total_thread_pool = workflow_thread_pool + activity_thread_pool
        logger.info("worker_workflow_thread_pool", count=workflow_thread_pool)
        logger.info("worker_activity_thread_pool", count=activity_thread_pool)
        logger.info("worker_total_thread_pool", count=total_thread_pool)
        self.client: Client | None = None
        self.worker: Worker | None = None
        self._worker_task: asyncio.Task[None] | None = None
        self._cluster_reconciliation_worker: PeriodicWorker | None = None
        self._cancellation_reconciliation_worker: PeriodicWorker | None = None
        self.activity_sync_service: ActivitySyncService | None = None
        self._authz_evaluator: RegoEvaluator | None = None

    def _build_concurrency_config(self) -> dict[str, int]:
        config: dict[str, int] = {}
        config["max_cached_workflows"] = self.max_cached_workflows
        config["max_concurrent_workflow_tasks"] = self.max_concurrent_workflow_tasks
        config["max_concurrent_activities"] = self.max_concurrent_activities
        return config

    async def start(self) -> None:
        """Start the Temporal worker.

        Connects to Temporal server and begins processing workflow tasks.

        Raises:
            Exception: If worker fails to start or connect to Temporal

        """
        try:
            logger.info(
                "Connecting to Temporal server",
                temporal_address=self.temporal_address,
                namespace=self.namespace,
            )

            # Derive the workflow auth HMAC key before the sandbox starts.
            init_signing_key()

            # Encrypt credential payloads in Temporal event history using AES-256-GCM.
            # Uses symmetric encrypt/decrypt (not one-way scrubbing) so workers can
            # still read credential data while it stays encrypted at rest in Temporal.
            encryption_key = key_from_string(get_encryption_key().get_secret_value())
            codec = CredentialPayloadCodec(encryption_key)
            data_converter = DataConverter(payload_codec=codec)
            self.client = await Client.connect(
                self.temporal_address,
                namespace=self.namespace,
                data_converter=data_converter,
                tls=build_temporal_tls_config(),
                interceptors=[WorkflowAuthClientInterceptor()],
            )

            logger.info("Connected to Temporal. Starting worker on queue", task_queue=self.task_queue)

            # Initialize activity publisher for streaming updates
            activity_publisher = ActivityUpdatePublisher()

            # Initialize activity sync service
            self.activity_sync_service = ActivitySyncService(
                temporal_client=self.client,
                session_factory=AsyncSessionLocal,
                activity_publisher=activity_publisher,
            )
            logger.info("Activity sync service initialized")

            # Register in global registry for access by internal activities
            set_activity_sync_service(self.activity_sync_service)

            # Recovered child completions emit telemetry during reconciliation, so initialize the
            # worker's Segment registry before processing stale executions.
            await initialize_telemetry()

            # Reconcile any executions stuck in non-terminal state from a previous worker crash
            try:
                await self.activity_sync_service.reconcile_stale_executions()
            except Exception:
                logger.exception("Startup reconciliation failed (non-fatal), worker continues")

            scheduled_launcher = ScheduledExecutionLauncher(
                session_factory=AsyncSessionLocal,
                task_queue=self.task_queue,
            )
            activities: list[Callable[..., Any]] = [
                *self._activity_registry.values(),
                scheduled_launcher.run,
            ]

            # Register the user-facing sub-workflow setup activity and its authz
            # evaluator only on the full worker. On the background worker this block
            # is skipped, so a policy-load failure cannot take down a worker that
            # never performs authorization.
            if self._enable_sub_workflow_setup:
                from syntara.workflow_runtime.engines.temporal.activities.sub_workflow_setup_activity import (  # noqa: PLC0415
                    SubWorkflowSetupActivity,
                )

                # The worker runs as a separate process from the API, so it loads
                # its own Rego policy (fails closed on an unhealthy evaluator).
                authz_evaluator = await _start_worker_authz_evaluator()
                self._authz_evaluator = authz_evaluator
                logger.info("Authorization evaluator ready for worker")

                sub_workflow_setup = SubWorkflowSetupActivity(
                    session_factory=AsyncSessionLocal,
                    task_queue=self.task_queue,
                    evaluator=authz_evaluator,
                )
                activities.append(sub_workflow_setup.run)

            # Create worker with workflows, activities, and interceptors
            logger.debug("creating_temporal_worker", task_queue=self.task_queue)
            logger.debug("worker_max_cached_workflows", value=self.max_cached_workflows)
            logger.debug("worker_max_concurrent_workflow_tasks", value=self.max_concurrent_workflow_tasks)
            logger.debug("worker_max_concurrent_activities", value=self.max_concurrent_activities)
            self.worker = Worker(
                self.client,
                task_queue=self.task_queue,
                workflows=[OrchestratorWorkflow, ScheduledWorkflowLauncher],
                activities=activities,
                interceptors=[
                    WorkflowAuthInterceptor(),
                    MonitoringWorkflowInterceptor(),
                    CredentialOutputInterceptor(),
                ],
                max_cached_workflows=self.max_cached_workflows,
                max_concurrent_workflow_tasks=self.max_concurrent_workflow_tasks,
                max_concurrent_activities=self.max_concurrent_activities,
            )

            # Start worker in background task
            self._worker_task = asyncio.create_task(self.worker.run())
            self._cluster_reconciliation_worker = get_cluster_reconciliation_worker()
            self._cluster_reconciliation_worker.start()
            self._cancellation_reconciliation_worker = get_cancellation_reconciliation_worker()
            self._cancellation_reconciliation_worker.start()
            concurrency = self._build_concurrency_config()
            logger.info("temporal_worker_started", task_queue=self.task_queue, **concurrency)

        except Exception:
            logger.exception("Failed to start Temporal worker")
            raise

    async def stop(self) -> None:
        """Stop the Temporal worker gracefully.

        Waits for in-progress tasks to complete before shutting down.
        """
        if self._cluster_reconciliation_worker is not None:
            await self._cluster_reconciliation_worker.stop()
            self._cluster_reconciliation_worker = None

        if self._cancellation_reconciliation_worker is not None:
            await self._cancellation_reconciliation_worker.stop()
            self._cancellation_reconciliation_worker = None

        # Shutdown activity sync service first
        if self.activity_sync_service:
            await self.activity_sync_service.shutdown()
            self.activity_sync_service = None

        # Unregister from global registry
        set_activity_sync_service(None)

        if self._worker_task:
            logger.info("Stopping Temporal worker...")

            # Cancel the worker task
            self._worker_task.cancel()

            try:
                await self._worker_task
            except asyncio.CancelledError:
                logger.info("Worker task cancelled successfully")

            self._worker_task = None

        # Flush pending telemetry events after worker has fully stopped
        flush_telemetry()

        # Release the authorization evaluator's Rego interpreter
        if self._authz_evaluator is not None:
            await self._authz_evaluator.stop()
            self._authz_evaluator = None

        # Client cleanup is handled automatically by Temporal SDK
        self.client = None

        logger.info("Temporal worker stopped")

    async def __aenter__(self) -> Self:
        """Async context manager entry."""
        await self.start()
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: types.TracebackType | None,
    ) -> None:
        """Async context manager exit."""
        _ = exc_type, exc_val, exc_tb  # Unused but required for __aexit__
        await self.stop()


class WorkerRegistry:
    """Registry for managing TemporalWorkerService lifecycle without global variables."""

    def __init__(self) -> None:
        """Initialize the registry."""
        self._worker: TemporalWorkerService | None = None

    def set_worker(self, worker: TemporalWorkerService | None) -> None:
        """Register the TemporalWorkerService instance.

        Args:
            worker: TemporalWorkerService instance or None

        """
        self._worker = worker

    def get_worker(self) -> TemporalWorkerService | None:
        """Get the registered TemporalWorkerService instance.

        Returns:
            TemporalWorkerService if registered, None otherwise

        """
        return self._worker


@lru_cache(maxsize=1)
def _get_worker_registry() -> WorkerRegistry:
    """Get the singleton WorkerRegistry instance.

    lru_cache provides thread-safe singleton without global mutable state.
    The registry itself manages the mutable worker reference.

    Returns:
        The shared WorkerRegistry instance

    """
    return WorkerRegistry()


async def start_worker(
    temporal_address: str | None = None,
    namespace: str | None = None,
    task_queue: str | None = None,
    activity_registry: dict[ActivityName, Callable[..., Any]] = ACTIVITY_REGISTRY,
    max_concurrent_activities: int | None = None,
) -> TemporalWorkerService:
    """Start the global Temporal worker service.

    This function should be called during application startup.

    Args:
        temporal_address: Temporal server address (default from settings)
        namespace: Temporal namespace (default from settings)
        task_queue: Task queue name (default from settings)
        activity_registry: Activity registry to use (defaults to full ACTIVITY_REGISTRY).
            Pass BACKGROUND_ACTIVITY_REGISTRY for the background queue worker.
        max_concurrent_activities: Override max concurrent activities. Defaults to
            ``settings.max_concurrent_activities``. Background workers should pass
            ``settings.background_worker_max_concurrent_activities``.

    Returns:
        TemporalWorkerService instance

    Example:
        >>> await start_worker()  # Called in app startup

    """
    registry = _get_worker_registry()
    existing_worker = registry.get_worker()

    if existing_worker is not None:
        logger.warning("Temporal worker already running")
        return existing_worker

    settings = get_settings()
    validate_execution_plane_settings(settings)
    worker_service = TemporalWorkerService(
        temporal_address=temporal_address or settings.temporal_address,
        namespace=namespace or settings.temporal_namespace,
        task_queue=task_queue or settings.task_queue,
        activity_registry=activity_registry,
        max_cached_workflows=settings.max_cached_workflows,
        max_concurrent_workflow_tasks=settings.max_concurrent_workflow_tasks,
        max_concurrent_activities=(
            max_concurrent_activities if max_concurrent_activities is not None else settings.max_concurrent_activities
        ),
    )

    logger.info("temporal_worker_service_created")
    logger.info("starting_temporal_worker", temporal_address=worker_service.temporal_address)
    logger.info("temporal_worker_namespace", namespace=worker_service.namespace)
    logger.info("temporal_worker_task_queue", task_queue=worker_service.task_queue)
    logger.info("temporal_worker_max_cached_workflows", value=worker_service.max_cached_workflows)
    logger.info("temporal_worker_max_concurrent_workflow_tasks", value=worker_service.max_concurrent_workflow_tasks)
    logger.info("temporal_worker_max_concurrent_activities", value=worker_service.max_concurrent_activities)
    logger.info("temporal_worker_config_complete")

    await worker_service.start()
    registry.set_worker(worker_service)

    return worker_service


async def stop_worker() -> None:
    """Stop the global Temporal worker service.

    This function should be called during application shutdown.

    Example:
        >>> await stop_worker()  # Called in app shutdown

    """
    registry = _get_worker_registry()
    worker_service = registry.get_worker()

    if worker_service is None:
        logger.warning("No Temporal worker running")
        return

    await worker_service.stop()
    registry.set_worker(None)


def get_worker() -> TemporalWorkerService | None:
    """Get the current worker service instance.

    Returns:
        TemporalWorkerService if started, None otherwise

    """
    return _get_worker_registry().get_worker()
