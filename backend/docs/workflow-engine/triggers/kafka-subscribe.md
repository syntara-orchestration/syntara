# Kafka Subscribe Trigger

**Kafka Subscribe** (`event_subscribe_trigger`) is an event trigger. It starts one workflow execution for each Kafka record that matches its topic, filter, and payload schema. It is not called through the executions or webhook APIs.

Subscribe runs in the event worker, outside the Temporal workflow. The worker decodes and filters the record, prepares the Execution, and starts Temporal. Once the execution starts, the trigger activity applies output mapping and registers the result under `trigger`, like other triggers. See [Trigger System Architecture](overview.md) for the shared trigger path.

Full Kafka behavior is in the [Kafka adapter](../../kafka.md#kafka-subscribe).

## Configuration

| Field | Required | Summary |
| --- | --- | --- |
| `integration_id` | Yes | Kafka Integration in the workflow project. Literal UUID. |
| `credential_id` | Yes | Runtime Kafka or mTLS Client Identity credential. Literal UUID. |
| `topic` | Yes | One exact topic. 1–249 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `-`. |
| `start` | No | `position`, `added_partition_position`, and `offset_gap_policy`. |
| `group_id` | No | Custom consumer group, 1–512 characters. Generated when omitted. |
| `payload_mode` | No | `data` or `message`. Controls the structured CloudEvents payload. |
| `input_schema` | No | JSON Schema Draft-07 for `payload`. `$ref` is rejected. |
| `filter` | No | CEL expression. See [CEL filtering](../../filtering.md). |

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
      input_schema:
        type: object
        required: [event_id, order_id]
        properties:
          event_id:
            type: string
          order_id:
            type: string
```

## Output

Each accepted record becomes the shared version 1 envelope. Without output mapping, downstream steps use `${trigger.payload}`, `${trigger.metadata}`, `${trigger.original}`, `${trigger.cloudevents}`, and `${trigger.envelope_version}`.

```yaml
    outputs:
      orderId: ${result.payload.order_id}
      eventId: ${result.payload.event_id}
```

Successor steps then use `${trigger.orderId}` and `${trigger.eventId}`.

## Behavior

- The first activation uses `start.position`. Partitions added later use `start.added_partition_position`.
- A missing or out-of-range established offset uses `start.offset_gap_policy`. `fail` holds only that partition.
- Deliveries are at-least-once. A record is checkpointed only after scheduling accepts it and the Execution row is persisted.
- Known invalid content is audited and skipped under safety checks. Unknown content stays held. There is no dead-letter queue.
- Changing the topic or Integration creates a new source generation. Republishing the same source keeps its group and position.
- There is no separate pause, resume, replay, or offset-reset API. Workflow publication controls the source.

## Related Documentation

- [Kafka adapter](../../kafka.md) — full configuration, positions, decoding, and operations
- [EventStreams](../../eventstreams.md) — shared lifecycle, envelope, and delivery rules
- [CEL filtering](../../filtering.md) — filter syntax and input view
- [Trigger System Architecture](overview.md) — shared trigger execution path
