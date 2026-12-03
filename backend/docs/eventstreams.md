# EventStreams

EventStreams connects external event sources to workflows. A transport adapter binds the shared event model to one system. Kafka is the current adapter.

Two workflow parts use EventStreams:

| Part | Kind | Runs in | Effect |
| --- | --- | --- | --- |
| Subscribe | Trigger | Event worker | Starts one execution for each accepted event. |
| Publish | Action node | Workflow worker | Sends one event from a running workflow. |

The adapter supplies the node type IDs. Kafka uses `event_subscribe_trigger` and `kafka_publish`.

## Where it fits

Subscribe is a trigger, not a node. It runs before an execution exists, so it cannot use node settings or earlier step output. Publish is an executor node and follows the normal action settings and continuation rules.

A workflow can use Subscribe alone, Publish alone, or both. Subscribe and Publish do not share a connection or a client.

## Source and subscription lifecycle

- Publishing an enabled workflow creates or updates its subscription.
- The subscription fixes the adapter, source generation, runtime credential, payload projection, payload schema, filter, and reading settings.
- A source generation is immutable. Changing the source address or the Integration creates a new generation with a new checkpoint.
- Reading settings can change on the same source. They apply only to position decisions that are not already saved.
- Republishing the same source keeps its checkpoint and consumer group.
- Unpublishing or disabling the workflow stops new intake. Accepted executions continue.
- Removing the trigger and republishing retires the source. A retired source keeps its positions and recovery evidence until deletion is safe.
- Hard deletion requires a retired source that is drained, with settled handoff evidence and terminal executions. Sources initialized before handoff tracking remain protected until their evidence is reconciled.
- There is no separate subscription create, read, update, delete, pause, resume, retry, manual recovery, or checkpoint-reset API (application programming interface). Workflow publication is the control plane.

## Event envelope

Every accepted event becomes one version 1 envelope, whatever the transport.

```json
{
  "envelope_version": 1,
  "payload": { "severity": "critical" },
  "original": {
    "value_base64": "eyJzZXZlcml0eSI6ImNyaXRpY2FsIn0=",
    "key_base64": "bm9kZS0x",
    "headers": [{ "name": "traceparent", "value_base64": null }]
  },
  "cloudevents": null,
  "metadata": {
    "transport": "example",
    "integration_id": "11111111-1111-4111-8111-111111111111",
    "subscription_id": "33333333-3333-4333-8333-333333333333",
    "source_generation": 1,
    "received_at": "2026-10-13T00:00:00Z"
  }
}
```

| Field | Meaning |
| --- | --- |
| `envelope_version` | Envelope contract version. The only supported value is `1`. |
| `payload` | The adapter's decoded payload projection. It can be an object, array, string, number, boolean, or `null`. |
| `original` | The exact source value, key, and ordered headers as base64. `null` and empty bytes stay distinct. |
| `cloudevents` | Normalized CloudEvents attributes, or `null` for an ordinary event. |
| `metadata` | Adapter-supplied source identity and receipt time. |

Adapters add their own coordinates to `metadata`. They do not change the other envelope fields.

### Payload projection

`payload_mode` controls how a structured CloudEvents message becomes `payload`:

- `data` uses the event data only. This is the model default and the legacy behavior.
- `message` uses the complete structured event, including its `data` or `data_base64` member. The current workflow builder saves this mode for new subscriptions.

Ordinary JSON and binary CloudEvents use their decoded JSON body in both modes. `input_schema` validates the selected `payload`, not the envelope.

The stored `cloudevents` field contains attributes only. It never duplicates event data. The in-memory filter view exposes normalized data at `input.cloudevents.data`.

Without output mapping, use `${trigger.payload}`, `${trigger.metadata}`, `${trigger.original}`, `${trigger.cloudevents}`, and `${trigger.envelope_version}`. With output mapping, `${result.*}` refers to the envelope before it is registered under the trigger namespace.

```yaml
outputs:
  orderId: ${result.payload.order_id}
  eventId: ${result.payload.event_id}
```

Successor steps then use `${trigger.orderId}` and `${trigger.eventId}`. The trigger node ID is also a namespace for these values.

## Delivery contract

- EventStreams provides at-least-once handoff to durable workflow scheduling.
- The filter runs before any Execution lookup or Temporal call. A no-match or evaluation error needs no execution work.
- An event is checkpointed only after scheduling accepts it and the normal Execution row is persisted. Workflow completion is not required.
- The runtime records a start attempt before making it. Confirmed acceptance and the Execution row settle the record in one transaction. A positive rejection releases that attempt. A timeout or lost response keeps the evidence for recovery.
- A checkpoint cannot cross an earlier record or an unresolved handoff. A skip batch holds its subscription revision until the checkpoint settles.
- Duplicate protection uses a stable delivery identity: deployment, source identity, source generation, workflow, subscription, and event coordinates. A redelivery reuses the accepted run or existing Execution while that evidence is retained.
- Execution, handoff, and scheduling evidence retention bounds the protection window.
- There is no separate delivery ledger, terminal proof cache, or handoff-recovery scanner.

## Failure model

| Failure | Behavior |
| --- | --- |
| Transient connection, authentication, or dependency | Event stays uncommitted. Retries use exponential backoff capped at 30 seconds, with no attempt limit. |
| Known invalid content | Content is recorded through the platform audit pipeline and skipped under the current lifecycle, revision, assignment, and ordering checks. |
| Unknown or uninspected content | Event stays held. It is not skipped. |
| Filter no-match or evaluation error | Event is skipped locally. No Execution and no delivery evidence are created. |
| Execution capacity | Event stays uncommitted and is retried later. |
| Unresolvable stream position | The adapter may hold the affected partition or stream while healthy siblings continue. |
| Disabled workflow or revoked credential | No new work starts. Accepted runs follow the normal execution policy. |
| Cancellation | Stops new work once observed. It cannot undo an acknowledged send. |

There is no dead-letter queue and no manual discard API. An accepted run is recovered before content is classified as invalid. A rejection audit is best-effort. Audit delivery is never checkpoint evidence, and an audit failure does not block an otherwise eligible skip.

## Worker placement and ordering

Event workers host subscriptions. Existing Temporal workers execute workflows.

### Placement authority

- Each deployment has one persisted deployment ID. Each worker process adds a fresh process ID.
- PostgreSQL stores the owner and lease on the subscription row.
- A lease records the subscription, owner, database observation time, and database expiry.
- A lease value alone does not open admission. Local authority starts only after the placement transaction commits and the session closes.
- Database time decides ownership. The local deadline starts before database I/O, so slow requests shorten the usable budget.
- Claims select active subscriptions whose workflow publication matches and whose lease is unassigned or expired.
- Claims take at most 100 subscriptions per batch and use `FOR UPDATE SKIP LOCKED`. A contended batch can return fewer.
- One process shares a guard per subscription across all local supervisors. The guard reserves the subscription before slow construction and releases it only after the old runner confirms stop. Two local supervisors cannot start the same subscription.
- Heartbeats renew membership. Draining is permanent for a process incarnation. A draining worker stops claiming and is excluded from targets, but may renew owned leases during shutdown.

### Startup and loss

- Admission stays closed during runner start. The worker checks authority after construction, after startup, and immediately before opening admission.
- Slow lookups and resource checks are followed by another authority check before execution preparation.
- If another local supervisor holds the reservation, the target reports `blocked` with reason `local_runner_busy`. This does not consume connection retry budget.
- Placement loss closes new admission and starts a bounded drain. A failed stop remains draining and prevents reacquisition or release.
- An uncertain database outcome raises `PlacementUncertainError`. Do not start a consumer or reclaim the subscription. Reconcile in a fresh session. A rollback, transfer, or expiry returns `PlacementLost`.
- Release placement only after a confirmed local stop. A stale owner, deployment, or expiry cannot clear another lease.
- Placement loss does not revoke transport assignment. Admitted handoffs may finish persisting accepted Executions. A checkpoint commit still requires current ownership, the local epoch, and the drain deadline.
- Placement expiry never cancels an accepted Temporal run or clears delivery evidence. Interrupted handoffs recover by redelivery; there is no separate scanner.

### Placement timing

| Setting | Default | Meaning |
| --- | --- | --- |
| Membership heartbeat | 20 seconds | Renewal cadence. |
| Worker membership lifetime | 60 seconds | Membership expiry. |
| Subscription placement lease | 60 seconds | Subscription ownership expiry. |

Both expiry values must be greater than the heartbeat interval. These defaults are separate from broker group and session timeouts. Leave margin for database latency, retries, process pauses, and clock behavior. Placement permits short takeover overlap; it is not strict execution fencing.

### Ordering and queues

- A worker processes each partition or stream in order, with one handoff at a time.
- Local queue bounds apply per worker, subscription, and partition. Overflow rewinds the unqueued tail; it never skips records.
- PostgreSQL is the source of truth. Redis hints are optional and losing a hint does not change state.
- Shutdown stops intake, drains within the configured deadline, stops clients, and releases placement after a confirmed local stop.

Isolated tests do not prove live database contention or validated fleet capacity.

## Transport adapter contract

A new adapter must supply:

| Responsibility | Contract |
| --- | --- |
| Integration type and parameters | Selects the adapter and validates the source address. |
| Source identity | Immutable per generation. A change creates a new generation. |
| Checkpoint model | Ordered positions, gap detection, and recovery. |
| Raw event | Value, key, ordered headers, and source metadata. |
| Decoder | The shared envelope, or a sanitized failure code. |
| Payload projection | A defined `data` or `message` projection where the source supports envelopes. |
| Credential validation | A runtime credential reference. Never the Integration management credential. |
| Address policy | The shared server-side request forgery (SSRF) and TLS (Transport Layer Security) rules. |
| Error mapping | Retryable, invalid content, or terminal. |
| Handoff evidence | A pre-start record that settles only on confirmed acceptance or positive rejection. |

Adapters reuse the shared trigger, envelope, scheduling, deduplication, placement, permission, and audit contracts. They do not add their own subscription API.

## Configuration and capacity

- `APP_EVENTSTREAM_ENABLED` starts the standalone event worker. It is off by default.
- Worker tuning uses code defaults. The adapter doc lists the full worker settings; they are not CRD (Custom Resource Definition) fields.
- `max_concurrent_workflows` limits concurrent executions. An event that cannot get a slot stays uncommitted and is retried later.

## Permissions and security

- `workflow:update` is required to configure, publish, unpublish, or test a subscription.
- The selected Integration must be visible to the user. A newly added Credential requires `credential:use` in the workflow project.
- Every adapter requires a runtime credential reference. The Integration management credential is used only for connector validation, never as a runtime fallback.
- Subscribe executions use the platform service principal. Workflow `created_by` is descriptive and does not grant per-event execution permission.
- Event values, keys, header values, credentials, and raw transport errors are kept out of operational logs and failure details. Adapters must preserve this rule.

## Compatibility and migration

- EventStreams node types are additive. Workflows that do not use them are unchanged.
- Migrations add the node type labels, subscription and source tables, and adapter position tables.
- Reading settings extend the stored JSONB configuration and need no new table or column. Older releases reject the new fields, so a binary downgrade is unsafe without a reviewed data migration.
- Stop event workers and settle position recovery before a downgrade. Preserve group IDs, initial partition sets, position records, and Execution or Temporal evidence.
- The upgrade clears legacy subscription pauses for subscriptions that match an enabled publication. Stop event workers first. Unpublish a workflow if it must stay stopped.
- The old delivery-ledger and runtime-observation tables were removed.
- Handoff tracking adds `event_source_handoffs` and a per-source marker. Stop and drain workers before that migration. The downgrade refuses to erase unresolved handoffs.
- Sources initialized before handoff tracking return `source_handoff_safety_unproven`. Do not flip the marker manually.

## Related documentation

- [Kafka adapter](kafka.md) — Kafka configuration, decoding, positions, Publish, and operations
- [CEL filtering](filtering.md) — expression language, input contract, and test API
- [Workflow definition guide](workflow-engine/workflow-definition-guide.md) — trigger, node, edge, and settings syntax
- [Expression system](workflow-engine/expression-system.md) — template and namespace syntax
