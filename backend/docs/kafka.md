# Kafka adapter for EventStreams

Kafka is the current EventStreams transport. It provides **Kafka Subscribe** over topics and **Kafka Publish** to topics. Shared trigger, envelope, delivery, and permission rules are in [EventStreams](eventstreams.md).

Subscribe runs in the event worker. Publish runs as a Temporal activity in the normal workflow worker, so that worker must reach the Integration brokers.

## Integration and credential

A Kafka Integration holds the cluster address and transport security. The supported modes are SASL_SSL (SASL, Simple Authentication and Security Layer, over TLS, Transport Layer Security), SSL, and PLAINTEXT.

| Field | Rules |
| --- | --- |
| `bootstrap_servers` | 1–20 `host:port` or `[ipv6]:port` values. |
| `security_protocol` | `SASL_SSL` (default), `SSL`, or `PLAINTEXT` with `allow_plaintext: true`. `SASL_PLAINTEXT` is rejected. |
| `sasl_mechanism` | `PLAIN`, `SCRAM-SHA-256` (default), or `SCRAM-SHA-512`. |
| `allow_plaintext` | Must be `true` for `PLAINTEXT`. |
| `ca_certificate` | Optional PEM-encoded CA (certificate authority) bundle. |
| `insecure_skip_tls_verify` | Off by default. When on, `ca_certificate` is cleared. |

A runtime credential reference is required in every mode. The Integration management credential is used only for connector validation. It is never a runtime fallback.

| Credential type | Fields | Use |
| --- | --- | --- |
| `Kafka` | `username`, `password` | SASL_SSL requires both. SSL and opted-in PLAINTEXT allow an empty credential. |
| `mTLS Client Identity` | `client_certificate`, `client_private_key`, optional `client_key_passphrase` | SSL only. TLS certificate verification must be on. |

An mTLS identity is rejected for SASL_SSL and PLAINTEXT. The client certificate and private key must be PEM, must match each other, and the key may be passphrase protected. CA trust still comes from the Integration.

Bootstrap, advertised broker, and reconnect addresses pass the shared address policy. TLS hostname verification stays on unless an administrator explicitly opts out. Each new connection uses an approved numeric address while TLS verifies the original broker hostname.

## Kafka Subscribe

Subscribe parameters are flat. The transport comes from the selected Integration.

| Field | Required | Type | Rules |
| --- | --- | --- | --- |
| `integration_id` | Yes | UUID (universally unique identifier) string | A visible, enabled Kafka Integration in the workflow project. Literal value; templates are rejected. |
| `credential_id` | Yes | UUID string | A runtime `Kafka` or `mTLS Client Identity` credential in the same project. Literal value. |
| `topic` | Yes | string | One exact topic. 1–249 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `-`. `.` and `..` are rejected. |
| `start` | No | object | Reading defaults. See the table below. |
| `group_id` | No | string or null | 1–512 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `-`. Null or omitted uses a generated group. |
| `payload_mode` | No | string | `data` (default) or `message`. See [Decoding](#decoding). |
| `input_schema` | No | object | JSON (JavaScript Object Notation) Schema Draft-07. Validates only `payload`. `$ref` is rejected and regex patterns are checked for ReDoS (regular expression denial of service). |
| `filter` | No | object | `{"expression": "<CEL>"}`. CEL (Common Expression Language). Maximum 16,384 characters. Empty means no filter. See [CEL filtering](filtering.md). |

| Start field | Values | Default | Applies to |
| --- | --- | --- | --- |
| `start.position` | `latest`, `earliest` | `latest` | The saved first partition set. |
| `start.added_partition_position` | `earliest`, `latest` | `earliest` | Partitions added later. |
| `start.offset_gap_policy` | `fail`, `earliest`, `latest` | `earliest` | Missing or out-of-range established offsets. |

The three `start` fields are independent. Unknown fields, arbitrary consumer properties, null policies, and unsupported values are rejected.

A source generation binds one Integration and exact topic. Its consumer group is fixed at the first successful publication, before worker activation. On a same-source republish, an omitted or null `group_id` preserves the existing group. A different explicit group is rejected. Group identifiers must be unique across stored sources, including retired sources kept for recovery.

Changing the topic or Integration creates a replacement source. It uses the new reading settings and needs a different custom group or a generated group. The retired source keeps its positions and recovery evidence.

```yaml
triggers:
  - id: incoming_orders
    type: event_subscribe_trigger
    name: Incoming orders
    parameters:
      integration_id: 11111111-1111-4111-8111-111111111111
      credential_id: 22222222-2222-4222-8222-222222222222
      topic: orders.incoming
      group_id: orders-workflow
      start:
        position: latest
        added_partition_position: earliest
        offset_gap_policy: earliest
      payload_mode: message
      input_schema:
        type: object
        required: [event_id, order_id, status]
        properties:
          event_id:
            type: string
          order_id:
            type: string
          status:
            type: string
            enum: [created, cancelled]
```

The published version fixes the source. A record starts an execution only when it matches the topic, the optional filter, the optional payload schema, and current capacity.

### Reading positions

The first verified complete partition set is saved in `KafkaSourceConfiguration.initial_partition_ids`. The set is immutable.

| Partition kind | Default start | Override |
| --- | --- | --- |
| `first_activation` | Read-committed visible end. | `start.position`. |
| `added_partition` | Earliest retained offset. It can be non-zero. | `start.added_partition_position`. |

A completed initialization is committed before the partition is marked ready. `source.initialized_at` is written once every member of the first set is confirmed. Adding a partition does not reset that timestamp or disturb ready partitions.

Valid Kafka group commits govern established partitions. Saved initial positions are not ongoing checkpoints. If an established offset is missing or out of range, `start.offset_gap_policy` decides:

- `earliest` selects the retained beginning. This is the default.
- `latest` selects the read-committed visible end.
- `fail` leaves that partition unresolved without moving its position. Healthy partitions continue.

A later published policy can resolve a `fail` gap only when no recovery decision was already saved. A pending recovery reuses its saved policy and boundary, even if the new policy is `fail`.

A genuinely new source can adopt a valid existing group offset. That offset wins over `start.position`. An established source with missing initialization history still requires recovery; it is not treated as new.

Reading-setting changes advance the configuration revision. Worker reconciliation drains the old runtime and applies the new configuration. Changes affect only position decisions that have not already been saved.

The consumer uses `auto_offset_reset="earliest"`. The transport observes out-of-range fetch responses before the SDK can hide them through an automatic reset. Affected partitions cannot return records or commit until explicit reconciliation seeks a verified boundary. A recovery token fences only the affected partition; other partitions keep their positions and continue.

A changed topic or cluster identity requires a new source generation. A metadata refresh verifies the source identity before fetch results or commits are used. Suspected topic loss stops the source when identity cannot be verified.

### Decoding

Subscribe accepts strict JSON values. It does not repair input.

- The value must be valid UTF-8 JSON. Duplicate member names, non-finite numbers, and excessive nesting are rejected.
- A null Kafka value is a tombstone. The four bytes `null` are a valid JSON `null`. Empty bytes are invalid JSON.
- A Confluent schema-registry frame, starting with a zero byte and a four-byte schema ID, is rejected. Avro, Protobuf, and other binary formats are unsupported.
- `content-type` may be `application/json` or a JSON suffix such as `application/vnd.example+json`. Charset must be UTF-8 when present.
- `application/cloudevents+json` selects structured CloudEvents before binary header detection. Required attributes are `specversion` (`1.0`), `id`, `source`, and `type`.
- A required `ce_specversion`, `ce_id`, `ce_source`, or `ce_type` header identifies a binary CloudEvents candidate. An incomplete candidate fails instead of falling back to ordinary JSON.
- CloudEvents header names must use lowercase `ce_` names. The `ce-` prefix is not recognized. Duplicate attributes, including identical duplicates, and null attribute values are malformed.
- Extension-only or optional-only headers do not identify a candidate. Message body shape never detects CloudEvents.
- Structured envelope attributes win over transport `ce_` headers. `data_base64` is accepted only when its decoded bytes are JSON and the declared content type is supported. Other data encodings are unsupported.

`payload_mode` selects the structured CloudEvents payload:

| Mode | `payload` for structured CloudEvents | Other content |
| --- | --- | --- |
| `data` | The event `data` member. | The decoded JSON body. |
| `message` | The complete structured event, including `data` or `data_base64`. | The decoded JSON body. |

The current workflow builder saves `message` for new subscriptions. Saved definitions without `payload_mode` keep `data`. To migrate, set `payload_mode: message` and update the schema and `${trigger.payload}` mappings together.

The stored `cloudevents` field contains attributes only. The in-memory filter view adds normalized event data at `input.cloudevents.data`, independent of `payload_mode`.

Limits apply before the workflow starts: 262,144 bytes for the raw value, 1,048,576 bytes for the encoded envelope, and 128 headers. Sizing includes keys, duplicate headers, base64 expansion, the decoded payload, attributes, metadata, and all original bytes.

| Decode failure code | Cause |
| --- | --- |
| `tombstone` | Null Kafka value. |
| `invalid_utf8`, `invalid_json` | Value is not strict UTF-8 JSON. |
| `duplicate_member`, `non_finite_number`, `excessive_nesting` | JSON safety limits. |
| `malformed_content_type`, `duplicate_content_type`, `unsupported_content_type` | Header or charset problem. |
| `registry_framing` | Confluent binary framing. |
| `value_too_large`, `envelope_too_large`, `too_many_headers` | Size limits. |
| `invalid_schema`, `schema_mismatch` | Payload schema problem. |
| `malformed_cloudevents`, `unsupported_cloudevents_version`, `unsupported_cloudevents_mode`, `unsupported_cloudevents_data` | CloudEvents problem. |

Before classifying content as invalid, the runner recovers an already accepted Execution or Temporal run. Known invalid content is then recorded as a sanitized `event_subscription_record_rejected` audit event and skipped under current lifecycle, revision, ownership, and ordering checks. Audit delivery is best-effort and is never offset evidence; an audit failure does not block an otherwise eligible skip. Unknown or uninspected content stays held.

## Kafka Publish

Publish sends one Kafka record from one workflow step. An array payload is one record, not a batch.

| Field | Required | Type | Rules |
| --- | --- | --- | --- |
| `integration_id` | Yes | UUID string | A visible, enabled Kafka Integration in the workflow project. Literal value. |
| `credential_id` | Yes | UUID string | A runtime `Kafka` or `mTLS Client Identity` credential in the workflow project. Required in every connection mode. |
| `topic` | Yes | string | One existing literal topic. Same naming rules as Subscribe. Templates are rejected. |
| `payload` | Yes | any JSON | Object, array, string, number, boolean, or explicit `null`. Templates can resolve to any JSON value. |
| `key` | No | object or null | Encoding object with `encoding` set to `utf-8` or `base64`, and a string `value`. Omitted or null means a Kafka null key. |
| `headers` | No | list or string | Ordered `{name, value}` entries, or one full-value template that resolves to that list. Maximum 128 entries. |
| `cloudevents_mode` | No | boolean | When `true`, add CloudEvents headers to the record. |
| `ce_type` | Conditional | string | Required with `cloudevents_mode`. Non-empty event type. Accepts templates. |
| `ce_source` | Conditional | string | Required with `cloudevents_mode`. Absolute or relative URI-reference. Accepts templates. |
| `settings` | No | object | Standard action settings: `timeout`, `retry_policy`, `continue_on_failure`, `expected_duration`, `disabled`. |

```yaml
nodes:
  - id: publish_outcome
    type: kafka_publish
    name: Publish outcome
    parameters:
      integration_id: 11111111-1111-4111-8111-111111111111
      credential_id: 22222222-2222-4222-8222-222222222222
      topic: orders.outcomes
      payload:
        order_id: ${trigger.payload.order_id}
        outcome: accepted
      key:
        encoding: utf-8
        value: ${trigger.payload.order_id}
      headers:
        - name: correlation-id
          value:
            encoding: utf-8
            value: ${trigger.payload.event_id}
        - name: binary-context
          value:
            encoding: base64
            value: AAEC
        - name: optional-context
          value: null
    settings:
      timeout: 30
      retry_policy:
        max_retries: 3
```

### Message contract

The payload is serialized as compact UTF-8 JSON with sorted object members. No JSON-string wrapper is added around an object or array.

| Payload | Kafka value bytes |
| --- | --- |
| `{"ok": true}` | `{"ok":true}` |
| `[1, 2]` | `[1,2]` |
| `"hello"` | `"hello"` |
| `42` | `42` |
| `false` | `false` |
| `null` | `null`, four bytes. This is not a tombstone. |

Keys and non-null header values use the same encoding object. UTF-8 preserves text without normalization. Base64 decoding is strict and is not repaired. An encoded empty string is empty bytes and stays distinct from null.

Headers keep list order and duplicate names. A `null` header value becomes a Kafka null value. An omitted or empty list means no user headers. A header template must resolve to the complete ordered list.

A full-value template preserves the resolved type. For example, `payload: ${trigger.payload.items}` can resolve to an array. A JSON-looking string stays a string. A missing reference fails before sending. The message is resolved once and reused unchanged across automatic action attempts.

Subscribe's `original.headers` uses `value_base64`. Forwarding those headers to Publish requires an explicit mapping into Publish's `{name, value: {encoding, value}}` shape.

Publish does not accept a partition selector, timestamp override, `acks` override, or arbitrary producer options. The producer supplies the timestamp. Key-based partitioning does not guarantee order across concurrent workflows, retries, or reruns.

### CloudEvents mode

Set `cloudevents_mode: true` to publish JSON event data with CloudEvents attributes in Kafka headers. Put only the event data in `payload`.

```json
{
  "cloudevents_mode": true,
  "ce_type": "com.example.order.completed",
  "ce_source": "/workflows/order-completion",
  "payload": { "outcome": "${previous_step.outcome}" }
}
```

Syntara sets `ce_specversion: 1.0`, generates a UUIDv4 `ce_id` and an RFC 3339 UTC `ce_time` ending in `Z`, and sets `content-type: application/json`. The ID and time are frozen before preparation and reused across automatic retries, worker recovery, and Temporal replay. A new invocation or workflow rerun generates new values; another send attempt can still publish a duplicate.

Custom headers cannot override the generated headers or `ce_type`/`ce_source`, including case variants. Additional `ce_*` attributes require unique lowercase names matching `ce_[a-z0-9]+` and non-null UTF-8 text without control characters. Base64 input is accepted when its decoded text is valid. `ce_data`, `ce_datacontenttype`, and `ce_extensions` are reserved. Other custom headers keep their ordinary byte, duplicate, and null rules.

Six CloudEvents headers count toward the 128-header limit, leaving room for at most 122 custom entries. Invalid CloudEvents configuration fails with non-retryable `kafka_invalid_message`. When the mode is off or omitted, `ce_type` and `ce_source` are omitted and the ordinary JSON, key, and header behavior applies.

### Delivery, retries, and cancellation

The producer always uses `acks=all` and native idempotence. Success means Kafka acknowledged the record. It does not mean a consumer processed it.

- The default action policy allows three retries after the initial send, with 1, 2, and 4 second delays. `max_retries: 0` disables additional action attempts. Native producer retransmission stays enabled.
- Each attempt defaults to 30 seconds. One 180-second invocation deadline covers preparation, queueing, attempts, and retry delays. Not every configured attempt is guaranteed to fit.
- Temporary transport, metadata, leader, and in-sync-replica failures can retry. Invalid input, oversized records, missing topics, authentication failures, authorization failures, revoked resources, and changed connection settings fail without another send.
- Native idempotence protects internal retransmission of the same send. A separate action attempt or workflow rerun can publish another copy. Consumers that need business deduplication must use their own stable identifier.
- Cancellation stops new action work once observed. A queued send can still complete. A late acknowledgment does not resume downstream execution.
- `delivery_status=not_sent` means no attempt could have queued a record. `delivery_status=unconfirmed` means delivery may have happened or cannot be ruled out. An earlier uncertain attempt is not erased by a later pre-send failure.

Connection settings and the resolved credential secret are frozen for one invocation. A later invocation resolves the current revision. Before each send, Publish rechecks that the Integration and Credential are enabled, in scope, compatible, and unchanged. Deleting, disabling, or changing connection settings stops further sends.

### Success output

```json
{
  "topic": "orders.outcomes",
  "partition": 2,
  "offset": "98321",
  "timestamp_ms": 1793354400000
}
```

`offset` is a decimal string so JavaScript keeps full precision. Unavailable offsets and timestamps are `null`.

### Failure codes

Failures use the normal activity failure mechanism. The `output` detail contains a stable `error_code`, a safe message, and `delivery_status`.

| Error code | Meaning | Another attempt |
| --- | --- | --- |
| `kafka_invalid_message` | Invalid payload, template result, key, headers, or CloudEvents config. | No |
| `kafka_message_too_large` | Kafka record or header-count limit exceeded. | No |
| `kafka_arguments_too_large` | Encoded Temporal arguments exceeded the transport limit. | No |
| `kafka_invalid_reference` | The Integration or Credential cannot be used. | No |
| `kafka_topic_not_found` | The topic is confirmed absent. | No |
| `kafka_authentication_failed` | Kafka rejected the runtime credential. | No |
| `kafka_authorization_failed` | Kafka denied the required operation. | No |
| `kafka_connection_failed` | The connection failed or was interrupted. | Yes |
| `kafka_metadata_unavailable` | Temporary topic or leader metadata failure. | Yes |
| `kafka_capacity_unavailable` | Worker publish capacity was unavailable before the deadline. | Yes |
| `kafka_timeout` | Delivery was not confirmed before the deadline. | Yes |
| `kafka_connection_settings_changed` | Connection settings differ from the frozen snapshot. | No |
| `kafka_producer_failed` | The producer is unavailable. Retryability follows the cause. | Varies |
| `kafka_unexpected_error` | Unclassified terminal failure. | No |

Errors omit message values, keys, header values, credentials, and raw broker exception text.

### Limits

| Limit or setting | Value |
| --- | --- |
| Kafka record size | 1,048,576 bytes, including key, headers, and record overhead. |
| Header entries | 128, including duplicates and null values. |
| Attempt timeout | 30 seconds by default, configurable through `settings.timeout`. |
| Invocation deadline | 180 seconds. |
| Producer idle expiry | 300 seconds. |
| Producer request timeout | 10,000 milliseconds. |
| Producer instances per worker | `max_concurrent_activities`; default 50. |

The broker or topic can impose a lower record limit. Its rejection is terminal. Messages are not split or truncated.

Administrators must provision topics. To prevent the producer from recreating a missing topic, set `auto.create.topics.enable=false`, or ensure the runtime identity has no cluster-level or topic-level `CREATE` permission. A connection test does not certify these broker-side protections.

## End-to-end example

This workflow starts on a matching order event and publishes the outcome to another topic.

```yaml
schema_version: "2.0.0"
name: order-events
description: Handle an incoming order and publish the outcome

triggers:
  - id: order_events
    type: event_subscribe_trigger
    name: Incoming orders
    parameters:
      integration_id: 11111111-1111-4111-8111-111111111111
      credential_id: 22222222-2222-4222-8222-222222222222
      topic: orders.incoming
      group_id: order-events
      start:
        position: latest
        added_partition_position: earliest
        offset_gap_policy: earliest
      payload_mode: data
      input_schema:
        type: object
        required: [event_id, order_id, status]
        properties:
          event_id:
            type: string
          order_id:
            type: string
          status:
            type: string
      filter:
        expression: input.payload.value.status == "created"
    outputs:
      orderId: ${result.payload.order_id}
      eventId: ${result.payload.event_id}

nodes:
  - id: publish_outcome
    type: kafka_publish
    name: Publish outcome
    parameters:
      integration_id: 11111111-1111-4111-8111-111111111111
      credential_id: 22222222-2222-4222-8222-222222222222
      topic: orders.outcomes
      payload:
        order_id: ${trigger.orderId}
        event_id: ${trigger.eventId}
        outcome: accepted
      key:
        encoding: utf-8
        value: ${trigger.orderId}
      headers:
        - name: correlation-id
          value:
            encoding: utf-8
            value: ${trigger.eventId}
    settings:
      timeout: 30
      retry_policy:
        max_retries: 3

edges:
  - from: order_events
    to: publish_outcome
```

Publishing makes the subscription active. With the defaults, the first activation starts at the visible end and added partitions start at the earliest retained offset. Older records are not replayed unless `start.position` is `earliest`. Unpublishing stops new intake but does not cancel accepted executions.

## Connection testing

```text
POST /api/v1/workflows/{workflow_id}/event_subscriptions/test
```

The workflow builder's **Test connection** button sends unsaved Integration, runtime credential, topic, and start values to this endpoint. It checks connectivity and topic metadata without publishing, starting an Execution, joining a consumer group, or committing offsets.

The route requires authentication and `workflow:update`. It validates access to the Integration and runtime credential. It does not verify topic-read or consumer-group permissions, and it never falls back to the management credential.

## Worker operations

Kafka workers host subscriptions. Existing Temporal workers execute workflows. The event worker uses five internal tables: subscriptions, immutable sources, worker membership, Kafka partition initial positions, and unresolved handoff fences.

The backend image packages `start-event-stream-worker`, which execs `python -m syntara.eventstreams.consumer_entrypoint`. The launcher is independent of the API and workflow workers.

The worker is disabled by default. `APP_EVENTSTREAM_ENABLED=true` is required to launch it, including with the Compose `eventstream` profile. When disabled, the process exits successfully. Local Compose uses `restart: on-failure`; a failed health check alone does not restart it. The separate `kafka` profile starts a disposable broker for local tests.

| Setting | Default |
| --- | --- |
| `eventstream_enabled` | `false` |
| `event_max_value_bytes` | `262144` |
| `event_max_envelope_bytes` | `1048576` |
| `event_max_headers` | `128` |
| `event_fetch_max_records` | `100` |
| `event_queue_max_records` | `100` |
| `event_queue_max_bytes` | `8388608` |
| `event_partition_max_records` | `10` |
| `event_processing_concurrency` | `8` |
| `event_fetch_timeout_ms` | `100` |
| `event_drain_timeout_seconds` | `20` |
| `event_worker_heartbeat_interval_seconds` | `20` |
| `event_worker_liveness_seconds` | `60` |
| `event_subscription_lease_seconds` | `60` |

The settings control worker enablement, value and header limits, fetch and queue bounds, processing concurrency, drain time, and placement leases.

Tuning values are code defaults. They are not passed through compose and are not CRD (Custom Resource Definition) fields. The AO operator exposes `enabled`, replica/resource/scheduling settings, and `terminationGracePeriodSeconds`; tuning fields from the earlier alpha API are removed.

The operator and local compose pass the pod/container grace through `--termination-grace-period-seconds`. Before dependency startup, the launcher checks that the grace strictly exceeds the backend drain setting plus a minimum cleanup allowance (currently 20 + 6 seconds with code defaults). The local compose grace is 60 seconds. The allowance is minimum headroom, not a measured worst-case shutdown bound.

PostgreSQL stores desired state and placement. Temporal stores accepted starts and their signed arguments. Redis sends optional reconciliation hints; database polling remains authoritative. Kafka and Redis are not compose startup dependencies, so a worker with no subscriptions can stay running.

Permit DNS, PostgreSQL, Temporal, optional Redis, and every bootstrap and metadata-advertised Kafka broker address and port. Private broker hostnames also need the Integration SSRF (server-side request forgery) allowlist. Operator-managed deployments supply `APP_INTEGRATION_URL_ALLOWED_HOSTS` through `spec.integrationURLAllowedHosts` to the API and runtime workers.

### Process-local probes

```bash
python -m syntara.eventstreams.consumer_health live
python -m syntara.eventstreams.consumer_health ready
```

The probe client talks to the worker event loop at `127.0.0.1:8768`. It accepts an optional `--port` from 1024 through 65535. It has no HTTP endpoint, Kubernetes Service, or published container port.

Liveness does not query Kafka, Redis, message traffic, or subscription lag. Readiness follows registration, heartbeat startup, and the first authoritative reconciliation, including an empty subscription list. Readiness closes permanently before shutdown drain and shared-client cleanup. Kubernetes startup and liveness probes use `live`; readiness and the local compose health check use `ready`.

### Placement and sizing

Placement leases each subscription to one worker. Kafka still owns partition assignment inside the group.

| Subscriptions | Workers | Target subscriptions per worker |
| --- | --- | --- |
| 100 | 3 | `34, 33, 33` |
| 2 | 3 | `1, 1, 0` |
| 0 | 3 | `0, 0, 0` |

Targets are counts, not workload estimates. A hot subscription stays on one worker, so uneven message rates can produce uneven load. Heartbeat and lease expiry use database time.

Shutdown closes intake, drains admitted work, stops Kafka clients, and releases placement after a confirmed local stop. Unresolved records stay uncommitted.

### Hard deletion

A retired source can be released only after its consumer is drained, its handoff fences are settled, and its executions are terminal. Workflow deletion keeps the existing guard for every non-terminal execution.

Sources initialized before handoff tracking return `source_handoff_safety_unproven`. Neither an expired lease nor an empty Execution list proves that an older worker did not receive Temporal acceptance. Their old handoffs require independent reconciliation. Do not flip `handoff_tracking` manually.

### Performance measurement

The Subscribe instrumentation runs only while the existing perf-test worker capture is active (`metrics.perf_test_mode`). Existing Kafka metrics keep their normal recording policy. `kafka_subscribe_stage_duration_ms` records consumer polling, decode/schema validation, filter precheck and payload evaluation, Execution lookup, lifecycle checks, preparation, admission reservation, Temporal start/lookup, normal Execution persistence and offset commit. Failed and cancelled attempts retain an error result. Persistence includes transaction commit; offset-commit duration covers a commit request and may represent many records. Poll duration includes the fetch wait and is not per-record latency.

Consumer receipt is captured immediately after the Kafka poll returns, before validation and runner queueing, in a private, non-serialized telemetry attribute. The existing public `metadata.received_at`, CEL input, signed delivery binding and workflow arguments remain unchanged. `kafka_subscribe_latency_ms` separately records record timestamp to receipt, receipt to handler, receipt to confirmed Temporal acceptance, and record timestamp to confirmed Temporal acceptance. The latter ends before Execution persistence; neither workflow activity start nor workflow completion is part of handoff latency. A monotonic elapsed interval advances the handler-entry wall-clock sample through acceptance.

Only Kafka LogAppendTime represents broker arrival. CreateTime remains producer age, and missing/future timestamps are reported explicitly. Broker/worker clock synchronization must be verified independently; the Redis calibration of raw sample timestamps does not calibrate Kafka latency values. Local admission handoff retries retain the metric receipt boundary in memory. Confirmed reuse of Execution or Temporal evidence is classified separately from a new matching workflow.

`kafka_subscribe_status` distinguishes acceptance, retained matching deliveries, no-matches, CEL errors, invalid content and held work. No-match/error records do not receive acceptance latency. Instrumentation performs no per-record database outcome writes or additional Temporal lookups and cannot make a record eligible for commit. Metrics failures do not block otherwise eligible processing.

Bounded raw captures include deterministic Execution/workflow IDs and numeric Kafka coordinates and the separate `metrics_received_at` boundary for test correlation, without content, credentials or topic names. Prometheus exports stage histograms, handoff histograms and outcome counters using bounded dimensions; raw identifiers are excluded. Capture capacity must account for all stage samples and retries, rather than message count alone. The harness must reject dropped or truncated captures.

## Migration and recovery

- `07f34fed0845` adds `kafka_publish` to the PostgreSQL node type enum. Without it, Kafka can acknowledge a record while execution or result persistence fails.
- `f8c2e5a13b70` adds `event_subscribe_trigger` to the same enum.
- `07ace57975ac` requires all event workers to stop. Its guard refuses live membership, unresolved legacy runtimes, pending position recovery, ambiguous source history, and delivery evidence without a matching confirmed Execution. It drops the delivery, capacity, and runtime tables while retaining normal Executions, source identities, placement fields, and Kafka positions. Downgrade recreates empty legacy tables and refuses retained event Executions or live workers.
- `d2a6c84e9b10` clears legacy pause flags for desired, non-retired subscriptions that match their workflow's current enabled publication. It advances their configuration revision.
- `e0b259f80479` adds `event_source_handoffs` and a per-source `handoff_tracking` marker. Stop and drain event workers before this migration. The downgrade refuses to erase unresolved handoffs.

The `start` and `group_id` settings extend the existing JSONB source configuration. They need no new table or column, but older releases reject the new fields. A binary downgrade is unsafe without a reviewed data migration.

After a database restore:

1. Stop every old event worker and prevent it from restarting.
2. Reconcile PostgreSQL, Kafka group offsets, and retained Temporal history. Restored Execution state alone does not prove a contiguous checkpoint.
3. Clear stale membership and placement only for the existing deployment UUID. `backend/samples/kafka/reset-placement.example.sql` is a manual example; it preserves sources, positions, and Executions.
4. Start workers only after source identity and retained evidence are trusted.

A restart repairs an interrupted handoff when the same source consumes the uncommitted record again. Kafka retention, compaction, and group-offset retention limit recovery. Advancing an offset cannot recover missing broker history. Recreating a local fixture broker also creates a new source.

## Troubleshooting

| Symptom | Likely cause | Action |
| --- | --- | --- |
| Subscription does not start | Worker disabled, workflow unpublished, or subscription not yet placed. | Set `APP_EVENTSTREAM_ENABLED=true`, publish the workflow, and check worker logs. Activation is asynchronous. |
| Worker reports `blocked` with `content_inspection_required` | Uninspected content or an unsafe position decision. | Check the record and position logs. Known invalid content is audited and skipped; unknown content is held. |
| Worker reports `blocked` with `recovery_gap` or `initialization_unresolved` | Offset gap or first-set initialization needs a decision. | Check `start.offset_gap_policy`. `fail` holds the partition until a later policy or manual reconciliation resolves it. |
| Records are skipped | Filter returned false, or content was invalid. | Check the CEL expression. For invalid content, search audit events for `event_subscription_record_rejected`. |
| No records after first publish | `start.position` is `latest`. | Set `earliest` before first publication, or produce a new record. |
| Records restart from old offsets | Gap policy is `earliest`. | Check `start.offset_gap_policy` and recovery logs. |
| Connection failures keep retrying | Broker, DNS, TLS, credential, or allowlist problem. | Correct the Integration or Credential. Retries reload the current settings. Backoff is capped at 30 seconds. |
| mTLS connection fails | Wrong mode, TLS verification off, or bad certificate/key. | Select SSL, enable TLS verification, and check the certificate, key, and passphrase. |
| Publish returns `kafka_invalid_reference` | Integration or Credential deleted, disabled, out of project scope, or wrong type. | Reselect a valid runtime credential and republish. |
| Publish returns `kafka_connection_settings_changed` | Brokers or security settings changed during the invocation. | Run the workflow again so it takes a new snapshot. |
| Publish returns `kafka_topic_not_found` | Topic is missing and auto-creation is not allowed. | Create the topic, or confirm broker auto-creation policy and runtime CREATE permission. |
| Publish returns `kafka_timeout` with `delivery_status=unconfirmed` | The deadline passed before acknowledgment. | Treat delivery as unknown. Deduplicate in the consumer with a business key. |
| Publish returns `kafka_arguments_too_large` | Resolved payload, key, headers, or credential snapshot exceed the Temporal argument limit. | Reduce the message size. Do not rely on Kafka's larger record limit. |

## Related documentation

- [EventStreams](eventstreams.md) — shared lifecycle, envelope, delivery, placement, and permissions
- [CEL filtering](filtering.md) — expression language, input contract, and test API
- `backend/samples/kafka/README.md` — broker, TLS, and reset examples
