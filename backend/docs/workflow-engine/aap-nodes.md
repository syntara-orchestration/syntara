# AAP Job Template and Workflow Job Template Nodes

Both AAP nodes dispatch work to the Execution Plane. Their Temporal activities share integration validation, runtime-context construction, credential forwarding, EP submission, and async-completion handling. Each activity keeps its existing Temporal activity name and argument layout. The result projectors remain separate because the two Actions have different output contracts.

For configuration fields, see `AAPJobTemplateExecutorParameters` and `AAPWorkflowJobTemplateExecutorParameters` in `workflow_core/models.py`. For output fields, see `AAPJobTemplateOutput` and `AAPWorkflowJobTemplateOutput` in the same file.

## Dispatch

The workflow engine resolves node parameters and credentials, resolves the selected AAP integration, and schedules the existing activity type for the node. The activity validates the parameters, puts the trusted endpoint and TLS settings in runtime context, and submits an `aap-job` or `aap-wf` Action to EP. A callback completes the Temporal activity when the Action finishes.

The shared helper in `workflow_runtime/engines/temporal/activities/ep/aap_dispatch_common.py` contains the common integration and dispatch behavior. Action-specific input preparation and result projection stay in each node's adapter and projector.

```mermaid
sequenceDiagram
    participant Engine as Workflow Engine
    participant Activity as AAP Temporal Activity
    participant EP as Execution Plane
    participant Action as aap-job or aap-wf Action
    participant Callback as AO completion handler

    Engine->>Activity: Schedule existing AAP activity type
    Activity->>EP: Submit work with trusted AAP runtime context
    EP->>Action: Run containerized Action
    Action->>EP: Return result
    EP->>Callback: Deliver completion
    Callback->>Activity: Complete async activity
    Activity-->>Engine: Return projected node output
```

## Integration and Authentication

Execution nodes require an AAP integration (`integration_id`) for the endpoint and TLS settings and a Syntara credential (`credential_id`) for authentication. The activity resolves the integration and passes its endpoint, SSL-verification flag, and optional CA certificate through trusted runtime context. Credentials are forwarded as credential bindings for the Action to resolve.

Design-time browsing uses `GET /api/v1/proxies/aap/*`, not these node fields. The proxy resolves the Gateway from the AAP integration and authenticates with the integration's management credential when `credential_id` is omitted. With one visible AAP integration, both query parameters may be omitted. With more than one, pass `integration_id`.

## Results and Errors

Each Action has its own result projector. The job projector validates `AAPJobTemplateOutput`; the workflow projector validates its `completed`/`failed` result contract. Both produce the node output shape and AAP audit events. EP-level terminal failures are translated into activity failures, including failures where the Action did not return a workload result.

## Differences Between Node Types

| Aspect | `aap_job_template` | `aap_workflow_job_template` |
|--------|-------------------|----------------------------|
| AAP resource | Job Template (single playbook) | Workflow Job Template (DAG of jobs) |
| Job-specific config | `verbosity`, `job_type`, `forks`, `job_slicing`, `diff_mode`, `instance_group`, `credentials` | `scm_branch` |
| Resource resolution | Supports inventory, instance group, and credential name-to-ID resolution | No inventory, instance-group, or credential overrides |
| EP Action | `aap-job` | `aap-wf` |

Both nodes use the same AAP integration and credential setup, while retaining their separate Action schemas and output models.

## Key Files

| File | What it does |
|------|-------------|
| `workflow_runtime/engines/temporal/activities/ep/aap_dispatch_common.py` | Shared AAP integration, activity metadata, EP dispatch, and async-completion helpers |
| `workflow_runtime/engines/temporal/activities/ep/aap_job_template_dispatch_activity.py` | Adapts job-template parameters and projects job results |
| `workflow_runtime/engines/temporal/activities/ep/aap_workflow_dispatch_activity.py` | Adapts workflow-template parameters and projects workflow results |
| `workflow_runtime/engines/temporal/activities/ep/aap_job_result.py` | Validates job results and emits job audit events |
| `workflow_runtime/engines/temporal/activities/ep/aap_workflow_result.py` | Validates workflow results and emits workflow audit events |
| `workflow_core/models.py` | Executor parameter, activity-name, and output models |
| `execution_plane/registry/manifests/aap-job.yaml` | Job Action input and output contract |
| `execution_plane/registry/manifests/aap-wf.yaml` | Workflow Action input and output contract |
