# Kafka Publish Node

**Kafka Publish** (`kafka_publish`) is an action node. It sends one Kafka record from one workflow step. An array payload is one record, not a batch. It runs as a Temporal activity in the normal workflow worker, so that worker must reach the Integration brokers.

Full message, retry, and error behavior is in the [Kafka adapter](../kafka.md#kafka-publish).

## Configuration

| Field | Required | Summary |
| --- | --- | --- |
| `integration_id` | Yes | Kafka Integration in the workflow project. Literal UUID. |
| `credential_id` | Yes | Runtime Kafka or mTLS Client Identity credential. Literal UUID. |
| `topic` | Yes | One existing literal topic. Templates are rejected. |
| `payload` | Yes | Any JSON value. Templates can resolve to any JSON value. |
| `key` | No | Encoding object with `encoding` set to `utf-8` or `base64` and a string `value`. Null means a Kafka null key. |
| `headers` | No | Ordered `{name, value}` entries or a full-value template. Maximum 128. |
| `cloudevents_mode` | No | Add CloudEvents headers to the record. |
| `ce_type` | Conditional | Required with `cloudevents_mode`. Accepts templates. |
| `ce_source` | Conditional | Required with `cloudevents_mode`. Accepts templates. |
| `settings` | No | Standard action settings: `timeout`, `retry_policy`, `continue_on_failure`, `expected_duration`, `disabled`. |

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
    settings:
      timeout: 30
      retry_policy:
        max_retries: 3
```

## Message Contract

- The payload is compact UTF-8 JSON with sorted object members.
- An explicit JSON `null` is the four-byte value `null`, not a tombstone.
- Base64 decoding is strict. An empty encoded value is empty bytes, distinct from null.
- Headers keep order and duplicate names. A null header value is a Kafka null value.
- A full-value template preserves the resolved type; a JSON-looking string stays a string.
- Publish does not accept a partition selector, timestamp override, `acks` override, or arbitrary producer options.

## CloudEvents Mode

Set `cloudevents_mode: true` and provide `ce_type` and `ce_source` to publish JSON data with CloudEvents headers.

- Syntara sets `ce_specversion`, generates `ce_id` and `ce_time`, and sets `content-type: application/json`.
- The generated ID and time are frozen for the invocation and reused across retries and replay.
- Custom headers cannot override generated headers, `ce_type`, or `ce_source`.
- Six CloudEvents headers count toward the 128-header limit, leaving 122 custom entries.
- `ce_data`, `ce_datacontenttype`, and `ce_extensions` are reserved.

## Delivery and Failures

- The producer uses `acks=all` and native idempotence. Success means Kafka acknowledged the record, not that a consumer processed it.
- Defaults allow three retries after the initial send, with 1, 2, and 4 second delays. Each attempt defaults to 30 seconds. One 180-second invocation deadline bounds the whole call.
- Temporary connection, metadata, leader, and in-sync-replica failures can retry. Invalid input, oversized records, missing topics, authentication failures, and changed connection settings fail without another send.
- Cancellation stops new work once observed. A queued send can still complete.
- `delivery_status=not_sent` means no attempt could have queued a record. `delivery_status=unconfirmed` means delivery may have happened.

Failures use the normal activity failure mechanism with a stable `error_code`, a safe message, and `delivery_status`. Message values, keys, header values, credentials, and raw broker errors are omitted.

## Related Documentation

- [Kafka adapter](../kafka.md#kafka-publish) — full message, CloudEvents, retry, and error contract
- [EventStreams](../eventstreams.md) — shared delivery and permission rules
- [Node Settings](node-settings.md) — timeout, retry, and continuation settings
- [Workflow Engine Architecture](workflow-engine-overview.md) — how action nodes are dispatched
