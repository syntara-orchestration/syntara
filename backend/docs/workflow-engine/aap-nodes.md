# AAP Job Template and Workflow Job Template Nodes

## Overview

The AAP nodes launch jobs on an Ansible Automation Platform controller. Both node types are always dispatched to the Execution Plane, where their containerized Actions run. The legacy in-process Workflow Job Template activity is registered only so histories recorded before the Execution Plane switch can be replayed; it is never scheduled for new executions.

For configuration fields, see `AAPJobTemplateExecutorParameters` and `AAPWorkflowJobTemplateExecutorParameters` in `workflow_core/models.py`. For output fields, see `AAPJobTemplateOutput` and `AAPWorkflowJobTemplateOutput` in the same file.

## Workflow Job Template: Fire and Poll

The fire-and-poll flow below describes the legacy in-process `aap_workflow_job_template` executor, retained for replay of histories recorded before the Execution Plane switch. New executions run both AAP node types through the Execution Plane dispatcher and the containerized Actions instead.

```mermaid
sequenceDiagram
    participant Engine as Workflow Engine
    participant Activity as AAP Workflow Job Template Activity
    participant AAP as AAP Controller
    participant Sync as activity_sync_service
    participant DB as PostgreSQL

    Engine->>Activity: Schedule activity
    Activity->>AAP: POST .../launch/ (resolve template, inventory, credentials)
    AAP-->>Activity: job_id
    Activity->>Activity: Build job_url from base_url + job_id
    Activity->>Engine: heartbeat({stop_monitor: true, partial_output: {job_id, job_url}})
    Sync->>DB: Write partial output (job_id + job_url available to UI immediately)

    loop Poll until terminal status
        Activity->>AAP: GET .../jobs/{id}/
        AAP-->>Activity: {status: "running", ...}
        Activity->>Engine: heartbeat (extends activity timeout)
    end

    AAP-->>Activity: {status: "successful", artifacts: {...}}
    Activity-->>Engine: {output: {job_id, job_url, job_status, artifacts, ...}}
```

### Why Fire-and-Poll (Not Webhooks)?

AAP lacks an outbound webhook/callback mechanism to notify Temporal of job completion. The native Workflow Job Template activity therefore polls AAP and uses Temporal heartbeats for liveness and early output. For the general rationale behind fire-and-poll (vs. async completion), see [Workflow Engine Overview — Execution Patterns](workflow-engine-overview.md#why-fire-and-poll-for-aap-job-template). The detailed mechanics — heartbeat-based early output, two-phase probe, and poll loop — are specific to this native activity and documented below.

Poll interval is configurable via `aap_poll_interval_seconds`.

## Early Output via Heartbeat

For the native Workflow Job Template activity, **job ID and job URL are available to the UI before the AAP job finishes.**

Immediately after launch (before polling begins), the activity sends a Temporal heartbeat with `partial_output`:

```python
partial_output = {"job_id": job_id, "job_url": job_url}
activity.heartbeat({HEARTBEAT_STOP_MONITOR: True, HEARTBEAT_PARTIAL_OUTPUT_KEY: partial_output})
```

The `activity_sync_service`'s **describe probe** detects this heartbeat and writes the partial output to the `ActivityExecution` record. This is a two-phase probe:

1. **Phase 1**: Detect activity STARTED state → update DB status to RUNNING
2. **Phase 2**: Detect `HEARTBEAT_STOP_MONITOR` flag → extract `partial_output` and persist to DB as `SyntheticPartialOutput`

The describe probe is a shared coordinator that tracks multiple pending activities. When it sees `stop_monitor: true`, it persists the partial output and removes this activity from its monitoring set; it does not stop the coordinator. Callback-driven activities can send multiple partial snapshots, which the coordinator persists as they arrive, then removes that activity's state after its final snapshot. The coordinator also removes an activity when it disappears from Temporal's pending activities. If no activities remain tracked, it waits for new scheduled-activity requests. There is no ten-minute idle-heartbeat expiry, so an activity that remains pending without a heartbeat stays tracked. A changed heartbeat resets the coordinator's polling backoff.

**Why this matters**: Users can click through to the AAP job output page to monitor progress while the node is still running. Without early output, they'd have to wait for the entire job to complete before seeing the job URL.

### Job URL Format

`build_aap_job_url()` in `aap_common.py` constructs: `{base_url}/execution/jobs/{job_type}/{job_id}/output`

Where `job_type` is `playbook` (job templates) or `workflow` (workflow job templates).

## Resource Resolution

Both node types support referencing AAP resources by ID or by name. Name-based references are resolved to IDs at launch time via AAP API calls. Job Template resolution runs inside the EP Action; Workflow Job Template resolution runs in the native activity:

- **Template**: Resolved by the EP Action for Job Templates and by the native activity for Workflow Job Templates
- **Inventory**: Optional for Job Templates
- **Instance group**: Optional for Job Templates
- **Credentials**: name-to-ID resolution (job templates only)
- **Labels**: name-to-ID resolution with **auto-creation** for missing labels

Name-based lookups require `organization_name` for disambiguation — validated by `AAPResourceReferenceMixin._validate_id_or_name_reference()`.

All config fields support template expressions (e.g., `${trigger.host}`), resolved by the workflow engine before the activity executes.

## Authentication

AAP **execution** nodes require an **AAP integration** (`integration_id` on the node config) for URL and TLS settings, and a **Syntara credential** (`credential_id`) for auth headers/token. Without an integration, the node fails with `ConfigError: "AAP integration not configured. Attach an AAP integration to this node."`

**Design-time browsing** (cascading dropdowns in the builder) uses `GET /api/v1/proxies/aap/*`, not these node fields. That proxy resolves the Gateway from the AAP integration and authenticates with the integration's management credential when `credential_id` is omitted. With one visible AAP integration, both query params may be omitted. With more than one, pass `integration_id`.

## Cancellation Propagation

When a Syntara execution is cancelled, the native Workflow Job Template activity receives `CancelledError`. The `handle_cancellation()` function in `aap_common.py`:

1. Detects `activity.is_cancelled()`
2. Sends `POST /api/controller/v2/{job_type}/{job_id}/cancel/` to AAP (best-effort — failure is logged, not retried)
3. Raises `CancelledError` to terminate the activity

**Why best-effort?** The AAP job may have already completed, or the AAP controller may be unreachable. Either way, the Syntara execution should transition to CANCELLED regardless of whether the AAP cancellation succeeded.

## Error Handling

### Failed AAP Jobs

When an AAP job reaches a terminal failure status (`failed`, `error`, `canceled`), the activity raises a **non-retryable** `ApplicationError` with the structured output (including `job_id`, `job_url`, `job_status`) as error details. This means:

- The job URL is accessible even when the node fails — users can click through to AAP for debugging
- The error is non-retryable because the job ran and failed — Temporal retry won't help

### Transient Errors During Polling

HTTP 5xx or connection errors during the poll loop are **absorbed** — logged and retried on the next poll cycle. Only persistent failures or timeouts cause the activity to fail. This is different from launch-phase errors, where HTTP status determines retryability (see [Retry Policies](retry-policies.md)).

## Differences Between Node Types

| Aspect | `aap_job_template` | `aap_workflow_job_template` |
|--------|-------------------|----------------------------|
| AAP resource | Job Template (single playbook) | Workflow Job Template (DAG of jobs) |
| Job-specific config | `verbosity`, `job_type`, `forks`, `job_slicing`, `diff_mode`, `instance_group`, `credentials` | `scm_branch` |
| Resource resolution | Supports inventory, instance group, and credential name-to-ID resolution | No inventory/instance group/credential overrides |

Both node types use the same terminal status set (`AAP_JOB_TERMINAL_STATUSES` in `aap_common.py`), which includes `canceled`, `failed`, `error`, and `successful`. The legacy Workflow Job Template activity shares helpers from `aap_common.py`; both containerized Actions run in the Execution Plane.

## Key Files

| File | What it does |
|------|-------------|
| `workflow_runtime/engines/temporal/activities/ep/aap_job_template_dispatch_activity.py` | Dispatches Job Template actions to the Execution Plane |
| `workflow_runtime/engines/temporal/activities/aap_workflow_job_template_activity.py` | Workflow job template activity (same pattern) |
| `workflow_runtime/engines/temporal/activities/aap_common.py` | Shared: `resolve_aap_auth()`, `poll_until_complete()`, `handle_cancellation()`, `build_aap_job_url()` |
| `workflow_core/models.py` | `AAPJobTemplateExecutorParameters`, `AAPWorkflowJobTemplateExecutorParameters`, output models |
| `schemas/workflows/v2/executors/aap_job_template.schema.json` | JSON Schema for config validation |
| `schemas/workflows/v2/executors/aap_workflow_job_template.schema.json` | JSON Schema for config validation |
