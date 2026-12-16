# Form Prompt Overview

A form prompt pauses a workflow and collects user input. A valid response resumes the
workflow through `submitted`; if the prompt times out, the workflow follows its configured
outcome. Other branches can continue and finish while the prompt is pending. Unlike an
approval, which collects a yes/no decision, a form prompt collects structured answers.

The sections follow the feature's own lifecycle: what an author defines, what the engine
creates when the step runs, what comes back when someone answers, and what happens when
nobody does.

## System Architecture

The worker creates a prompt and pauses; the browser submits a response that resumes the
workflow.

```mermaid
flowchart TD
    subgraph Worker["Temporal worker"]
        OW["OrchestratorWorkflow"] --> MX["WorkflowFormPromptMixin<br/>_execute_form_prompt_node()"]
        MX --> ACT["create_form_prompt_activity<br/>raise_complete_async()"]
    end
    subgraph API["Syntara API"]
        FR["forms/router.py<br/>/form_prompts"] --> FS["FormPromptService"]
        ER["POST /executions/{execution_id}/activities/{activity_id}/signal<br/>workflows/executions_router.py"] --> ES["ExecutionService<br/>handle_activity_callback()"]
    end
    DB[("form_prompts<br/>(PostgreSQL)")]
    UI["Browser"]

    ACT -->|"POST /form_prompts"| FR
    FS --> DB
    UI -->|"GET /form_prompts"| FR
    UI -->|"POST /form_prompts/{id}/submit"| FR
    FS -->|"WorkflowApiClient"| ER
    ES -->|"complete_async_activity()"| ACT
```

Key properties:

- **`forms/` owns prompts; `workflows/` owns the step.** The forms domain owns prompt
  records, field definitions, validation, authorization, and audit events. The workflows
  domain owns the step and its execution.
- The worker creates prompts through the Forms API, which signals the workflow after
  submission.
- **Prompts are execution-time snapshots.** Each prompt accepts one response and saves the form,
  resolved options, and presentation shown to the responder. Later workflow edits do not
  change an in-flight prompt.
- **Forms collect structured values only.** File uploads and encrypted-secret fields are not
  supported; `display: "masked"` masks the input while it is being entered but does not encrypt
  or redact values.
- Temporal tracks whether the step is waiting; Postgres stores the prompt and its response.
  Signal delivery and cleanup are best-effort; see [Current Limitations](#current-limitations).

## Form Definitions, Fields, and Parameters

Form definitions list the fields a user will fill in. Authors choose each field's type from the
supported set and configure its label, required status, and other settings. Form parameters
configure the form itself. Most field, option, and validation rules are
shared by form prompts and form triggers. See [Form Definitions](form-definitions.md) for the
full guide, including where the two differ and how the server generates a schema for the prompt's
normalized `response_data`.

## The Form Prompt Step

A `form_prompt` step has two output ports, `submitted` and `fallback`. The `fallback` port is only reachable when the step's
`continue_on_failure` setting is enabled.

### Responders

`responder_users` and `responder_groups` limit who can answer. They use usernames and group
names so references are preserved during workflow export and import. The names are resolved when the
step starts. Any names that resolve are enforced, while unresolved names grant no access.
If all names in a nonempty configured list fail to resolve, the workflow node fails before
creating a prompt. If some names
resolve, only those responders may submit. Every submitter must also have
`form_prompt:submit` permission in the prompt's project; responder lists only narrow who
may submit. If both authored lists are empty, any user with that permission may
submit. See [Authorization](#authorization) for the full checks.

### The response window

The step's `response_window` parameter, or the
`workflow_engine.form_prompt_response_window_seconds` runtime setting (default 24 hours)
when the parameter is absent, sets how long a responder has. It becomes an absolute instant,
`timeout_at`, when the step starts — fixed from that moment, so changing the runtime setting
mid-flight does not move a running prompt's deadline.

Human-in-the-loop steps use dedicated parameters — `response_window` here and
`decision_window` for approvals. See
[Node Settings](../workflow-engine/node-settings.md) and [Runtime Settings](../runtime-settings.md).

## Creating the Prompt

There is no separate form resource. Authors define `form_definition` in a workflow step,
which is the source of truth. At runtime, each prompt stores a snapshot of that definition
and its presentation fields alongside the response. Workflow edits do not change the form an
in-flight responder sees.

Status moves from `pending` to `submitted`, `expired`, or `cancelled`. The latter three are
terminal states:

```mermaid
stateDiagram-v2
    [*] --> pending: create_form_prompt_activity
    pending --> submitted: POST /form_prompts/{id}/submit
    pending --> expired: response window closed
    pending --> cancelled: workflow cancelled
    submitted --> [*]
    expired --> [*]
    cancelled --> [*]
```

### One prompt per step, per loop iteration

Each workflow execution creates one prompt per step instance, with a separate prompt for
each loop iteration. The Forms API's uniqueness constraint prevents a second row for the same
execution, step, and iteration. If the Forms API saves a prompt but the worker times out
before receiving the success response, a retry for the same Temporal activity returns the
existing prompt when it is still pending and its response deadline has not elapsed. This
replay intentionally returns `201 Created`, the same status as first creation. A duplicate
with a different activity ID, a missing row after a uniqueness conflict, a prompt that is no
longer pending, or a pending prompt whose deadline has elapsed returns `409 Conflict`.
The form-prompt activity has no Temporal retries, but the API can safely resolve a replay
when the worker or HTTP layer retries the same activity request. See
[Current Limitations](#current-limitations).

### The pause

Prompts can wait for days, so the worker creates the prompt and completes the activity
asynchronously, freeing its worker slot. Temporal keeps the activity pending until a
response, timeout, or cancellation. Approvals, agentic steps, and wait steps use the same
signal-based pattern; see [Why Async Completion via Signals](../workflow-engine/workflow-engine-overview.md#why-async-completion-via-signals-approval-form-prompt-agentic-wait)
and [Approval Execution Pattern](../approvals/approval-execution-pattern.md).

The activity timeout follows the response window with a small buffer. It ends unanswered
waits and drives [timeout handling](#timeout-and-cleanup); the buffer does not extend the
submission window.

### Dispatch

`WorkflowFormPromptMixin` prepares the prompt by checking its route, resolving options and
responders, setting the deadline, and removing credentials from the message. Activity IDs
include loop indices so each loop iteration has a unique ID. See
[Dispatching to Activities](../workflow-engine/workflow-engine-overview.md#dispatching-to-activities)
for replay requirements.

## Responding

A prompt can be submitted once. `pending` is the only nonterminal status;
`submitted`, `expired`, and `cancelled` are terminal. The batch endpoint can expire or cancel
prompts, but cannot submit on a user's behalf.

Responses are validated against the prompt's saved form. Each field's `required` setting
and defaults determine whether its value is acceptable; dropdown and multi-select answers
must match the saved options. Validation returns all field errors together, and unanswered
optional fields are omitted from `response_data`.

### Resume

```mermaid
sequenceDiagram
    participant U as Responder (UI)
    participant F as Forms API
    participant DB as PostgreSQL
    participant W as Workflow API
    participant T as Temporal

    U->>F: Submit response
    F->>DB: Save if pending and before deadline
    F->>W: Signal waiting activity
    W->>T: Complete async activity
    T-->>W: Resume workflow
    F-->>U: Return result (and any signal delivery error)
```

The Forms API saves a response only while the prompt is pending and before its deadline.
The conditional update accepts only one submission when responses arrive concurrently or a
submission races the deadline.

After saving, the API makes immediate retries for transient signal-delivery failures. If
delivery still fails, it returns a delivery error but keeps the response committed. There is
no durable retry or recovery path, so the response cannot be resubmitted and the workflow
can remain paused until its timeout. See [Current Limitations](#current-limitations).

Only submitted responses arrive by signal. Timeout and cancellation use their own workflow
paths. Downstream steps reference submitted values with
`${<step_id>.response_data.<value_name>}`.

## Timeout and Cleanup

Temporal's activity timeout handles unanswered prompts. The workflow marks the prompt
expired on a best-effort basis, then applies `continue_on_failure` and `fallback_decision`:

| `continue_on_failure` | `fallback_decision` | Result |
|---|---|---|
| `false` | — | The step fails and the workflow fails |
| `true` | `fallback` (default) | Continue the workflow on the `fallback` branch |
| `true` | `submit` | Continue on the `submitted` branch with empty output |

### Cancellation and detachment

When a workflow is cancelled or finishes while prompts remain pending, the engine best-effort
updates those prompts and resolves their waiting activities. Cleanup errors do not fail the
workflow. If an uncaught workflow error occurs while prompts are pending, or Temporal
force-terminates the workflow, these cleanup paths do not run; see
[Current Limitations](#current-limitations).

## API Surface

Browsers use `/form_prompts` to list, read, and submit prompts under RBAC. The Temporal
worker uses internal, mTLS-only operations to create prompts and update their status in
batches. After submission, the Forms API calls the workflows-owned
`POST /executions/{execution_id}/activities/{activity_id}/signal` endpoint to resume the
waiting activity.

The API returns a creation receipt to the worker, a full prompt to the responder, and a
compact row for task lists. See the [Forms API specification](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/schemas/forms/openapi.yaml)
and [OpenAPI Spec Management](../standards/openapi-spec-management.md).

## Authorization

Submitting a response passes two independent checks, and both must succeed.

```mermaid
flowchart TD
    Req["POST /form_prompts/{id}/submit"] --> RBAC{"PermissionChecker<br/>form_prompt:submit<br/>(resource-scoped)"}
    RBAC -->|deny| D403a["403"]
    RBAC -->|allow| Resp{"_validate_responder()"}
    Resp -->|"no responders configured"| OK["Proceed"]
    Resp -->|"resolved responder entries exist"| Match{"caller matches resolved user/group?"}
    Match -->|yes| OK
    Match -->|no| D403b["FormPromptNotAuthorizedError → 403"]
    Resp -->|"all resolved responder records were later removed"| D403b
```

**Tier 1 — RBAC.** For a GET or submit request on one prompt, the API checks the matching
permission: `form_prompt:read` for GET and `form_prompt:submit` for submit. System roles
grant these permissions globally; project roles grant them within the prompt's project. For
a list request, the API returns only prompts from projects the caller is allowed to access.

| Action | System roles | Project roles |
|---|---|---|
| `form_prompt:read` | admin, auditor | project-admin, project-user, project-auditor |
| `form_prompt:submit` | admin | project-admin |

**Tier 2 — the responder list**, checked inside the service where the relationships are
loaded. Naming responders **narrows** tier 1, never widens it: a listed user still needs
`form_prompt:submit`.

`POST /form_prompts` (create) and `POST /form_prompts/batch` are internal endpoints. They
are left out of the public API schema and gated by `require_internal_service` rather than
RBAC. Only allowlisted service identities authenticated with mTLS, such as the Temporal
worker, can call them. User bearer tokens are rejected whatever the user's roles. So is any
request with an `Authorization` header, even with a valid service cert, because a bearer
token would otherwise take precedence and the request would run as that user. The
endpoints fail closed when S2S TLS is disabled. See
[S2S Certificate Authentication](../s2s-cert-authentication.md).

One authorization carve-out is specific to this feature: the builder's responder picker
needs to list who *could* answer a prompt, which is an authz introspection query a workflow
author may not otherwise be allowed to run. `authz/router.py` gates it narrowly — someone
who can edit workflows in a project may ask who can submit form prompts there — rather than
granting general introspection. Approvals have the equivalent carve-out.

## Observability

Four audit events live in `forms/audit/form_prompt.py`. Lifecycle events use the workflow
category and a form prompt URN; responder-list denials use the security category:

| Audit event | Severity | Actor | Audit payload | Segment event |
|---|---|---|---|---|
| `form_prompt_created` | INFO | SYSTEM | Dispatched **inside the create transaction** via the transactional outbox, so prompt and audit row commit atomically; includes `created_at`, `field_count` | `form_prompt_presented`: `workflow_execution_id`, `prompt_node_id`, `field_count` |
| `form_prompt_submitted` | INFO | Resolved from the principal | `outcome`, `submitted_at`, `wait_time_ms`, `field_count` | `form_prompt_submitted`: `workflow_execution_id`, `prompt_node_id`, `wait_time_ms`, `field_count`, `outcome` |
| `form_prompt_expired` | WARNING | SYSTEM | `created_at`, `expired_at`, `timeout_at`, `field_count`, `wait_time_ms` | `form_prompt_timed_out`: `workflow_execution_id`, `prompt_node_id`, `field_count`, `wait_time_ms` |
| `authorization_denied` | WARNING | Resolved from the principal | `resource_type`, `action` | `form_prompt_access_denied`: `workflow_execution_id`, `prompt_node_id`, `action` |

Submission audit events contain metadata, not submitted field values. Values are stored with
the prompt and protected by normal form-prompt read permissions. `display: "masked"` is a
rendering hint; submitted values are not encrypted or redacted.

Telemetry errors are swallowed so they cannot affect prompt lifecycle changes or a submission.

Handoff latency uses a monotonic clock within one process; resume latency uses Temporal
history timestamps. Neither metric compares clocks across hosts.

Errors use RFC 9457 problem details. See [Audit](../audit.md) and
[Observability](../standards/observability.md).

### Adding a New Field Type or Parameter

For steps to add a field type or form parameter, see
[Extending Forms](form-definitions.md#extending-forms).

## Current Limitations

- **Some duplicate creates cannot be replayed.** The API returns `409 Conflict` if a
  uniqueness conflict has no corresponding row, belongs to a different Temporal activity,
  the existing prompt is no longer pending, or its deadline has elapsed while its status
  remains pending. Those conflicts fail the activity. A retry for the same activity reuses
  the existing prompt only while it is pending and before its deadline, and returns
  `201 Created`. See
  [One prompt per step, per loop iteration](#one-prompt-per-step-per-loop-iteration).
- **Signal delivery has no durable recovery.** The response is saved before signaling the
  workflow. Transient failures are retried immediately; if delivery still fails, the response
  cannot be resubmitted and the workflow may remain paused until timeout. See [Resume](#resume).
- **There is no prompt sweeper.** If a workflow ends outside the normal timeout or
  cancellation paths, its prompt row can remain `pending` indefinitely. Late submissions are
  still rejected. See [Cancellation and detachment](#cancellation-and-detachment).
## Related Documentation

- [Form Definitions](form-definitions.md) — field types and validation shared
  by form prompts and form triggers
- [Workflow Engine Architecture](../workflow-engine/workflow-engine-overview.md) — graph
  execution, async completion, and live-status sync shared by every step type
- [Form Trigger](../workflow-engine/triggers/form-trigger.md) — the sibling collection point
  that starts a workflow instead of pausing one
- [Approval Overview](../approvals/approval-overview.md) — the sibling human-in-the-loop step
- [Approval Execution Pattern](../approvals/approval-execution-pattern.md) — the
  async-completion/signal pattern in detail
- [Node Settings](../workflow-engine/node-settings.md) — settings tiers, timeout, and
  continue-on-failure resolution
- [Runtime Settings](../runtime-settings.md) — the settings catalog and resolution order
- [Expression System](../workflow-engine/expression-system.md) — the `${...}` namespace
- [Authorization](../authorization.md) — RBAC, PermissionChecker, VisibilityFilter
- [Audit](../audit.md) — audit event pipeline and transactional outbox
- [Forms API Specification](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/schemas/forms/openapi.yaml)
