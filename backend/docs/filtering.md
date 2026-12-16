# CEL filtering

Filtering uses CEL (Common Expression Language). One optional expression decides whether an input is accepted. The filter engine is shared and transport-neutral; EventStreams is the current caller.

A filter is a boolean expression over one root variable, `input`. The caller supplies `input` as JSON (JavaScript Object Notation). The engine returns `match`, `no_match`, or `evaluation_error`.

## Expression basics

| Form | Example |
| --- | --- |
| Comparison | `input.severity == "critical"` |
| Boolean logic | `input.enabled && !input.archived` |
| Membership | `"prod" in input.environments` |
| Field or index access | `input.order.id`, `input["event-type"]`, `input[0]` |
| Ternary | `input.retry > 0 ? true : false` |
| Size and type | `size(input.items) > 0`, `type(input) == type(1)` |
| String methods | `input.host.startsWith("prod-")` |
| Regular expression | `input.id.matches("^order-[0-9]+$")` |
| Collection predicates | `input.items.all(item, item.quantity > 0)` |
| Presence | `has(input.optional_field)` |

Standard CEL operators and functions are available, including `==`, `!=`, `<`, `<=`, `>`, `>=`, `&&`, `||`, `!`, `+`, `-`, `*`, `/`, `%`, `in`, `size`, `type`, `int`, `double`, `string`, `bool`, and the `all`, `exists`, `exists_one`, `map`, and `filter` macros.

`matches` uses RE2 (a regular expression engine) syntax and is case-sensitive by default. Use `^` and `$` for a whole-value match, or `(?i)` for case-insensitive matching.

```text
input.severity == "critical"

input.environments.exists(env, env == "prod" || env == "stage")

input.host.matches("^(prod|stage)-[0-9]+$")
```

The expression must produce a boolean. A statically non-boolean expression is rejected at compile time. A dynamic expression is checked when it runs; a non-boolean result is an evaluation error.

## Input contract

`input` can be any JSON value:

| Input value | Accepted |
| --- | --- |
| `null`, `true`, `false` | Yes. |
| String | Yes, must be valid UTF-8 (a text encoding). |
| Integer | Yes, signed 64-bit. |
| Float | Yes, finite only. |
| Array | Yes, recursively validated. |
| Object | Yes, with text keys and recursively validated values. |
| Bytes, tuples, non-text keys, NaN, infinity, recursive values | No. |

There is no implicit type coercion. A string stays a string, a number stays a number, and a null is distinct from a missing field.

- A present field with value `null` is present. `has(input.value)` is true.
- A missing field produces `no_match` for the whole expression. This includes comparisons, negation, and `has()`.
- `has()` must select a field, as in `has(input.field)`. `has(input)` and `has(input["field"])` are rejected at compile time.
- Arithmetic on zero, out-of-range indexes, and invalid regex patterns are evaluation errors.

## Outcomes

| Outcome | Meaning |
| --- | --- |
| `match` | Expression returned `true`. |
| `no_match` | Expression returned `false`, or referenced a missing field. |
| `evaluation_error` | Input or runtime type was invalid, or evaluation failed. |

| Error code | Cause |
| --- | --- |
| `filter_invalid_input` | Input is not valid JSON for CEL, or exceeds a value limit. |
| `filter_non_boolean` | Expression returned a value that is not a boolean. |
| `filter_wrong_type` | Operation or field access used an incompatible runtime type. |
| `filter_evaluation_failed` | Division by zero, invalid regex, or another runtime failure. |

Results never include the expression text or input contents.

## Validation

Compilation checks syntax, names, supported functions, macro arguments, and any statically known type. It rejects the expression with one of these codes:

| Code | Cause |
| --- | --- |
| `filter_invalid_expression` | General compile failure. |
| `filter_invalid_syntax` | Syntax error. |
| `filter_unsupported_variable` | Name other than `input` at the root. |
| `filter_unsupported_function` | Unknown function. |
| `filter_unsupported_construct` | Unsupported language construct. |
| `filter_invalid_macro` | Invalid `has()` or other macro argument. |
| `filter_non_boolean` | Static result type is not boolean. |

Compiler errors include a one-based line and column when the engine reports them. They do not include the source excerpt.

Saved filters compile once and reuse the prepared program. Each evaluation uses a fresh activation, so values never leak between inputs. The test endpoint compiles the supplied expression for that request.

An expression is limited to 16,384 characters. Empty or whitespace-only text means no filter and returns `match`.
Active filters accept up to 256 KiB of UTF-8 JSON, including the Kafka filter view. A conservative work estimate also rejects expressions whose checked syntax and input collections exceed the evaluation budget. Oversized input returns `filter_invalid_input`; over-budget work returns `filter_evaluation_failed`.

## Test endpoint

```text
POST /api/v1/filtering/test
```

The endpoint is stateless. It requires authentication and `workflow:create` permission in at least one project. It does not read or change stored resources.

Request:

```json
{
  "expression": "input.severity == \"critical\"",
  "input": { "severity": "critical" }
}
```

| Field | Required | Rules |
| --- | --- | --- |
| `expression` | No | String or `null`, maximum 16,384 characters. Omitted, empty, or whitespace-only means no filter. |
| `input` | Yes | Any JSON value, including `null`. |

Unknown request fields are rejected. A successful evaluation returns HTTP (Hypertext Transfer Protocol) 200:

```json
{
  "outcome": "match",
  "error_code": null
}
```

An invalid expression or request returns HTTP 422 with an RFC 9457 (Problem Details) body:

```json
{
  "type": "https://api.example.com/errors/validation-error",
  "title": "Invalid CEL filter expression",
  "detail": "filter_invalid_syntax",
  "code": "filter_invalid_syntax",
  "retryable": false,
  "line": 1,
  "column": 14
}
```

`API_URL` is the backend base URL. `TOKEN` is a bearer token for an authenticated user.

```bash
curl -sS -X POST "$API_URL/api/v1/filtering/test" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"expression":"input.severity == \"critical\"","input":{"severity":"critical"}}'
```

## Adapter-provided input

A caller may build a richer `input` before evaluation. The filter engine does not require a fixed schema.

EventStreams builds this view:

| Field | Content |
| --- | --- |
| `input.key` | `kind` (`text`, `binary`, `null`), `text` for strict UTF-8, and `base64` bytes. |
| `input.headers` | Exact header names mapped to ordered value lists. Duplicate names are preserved. |
| `input.payload` | `state` (`not_decoded`, `decoded`, `decode_error`) and `value` for decoded JSON. |
| `input.metadata` | Source coordinates, receipt time, and subscription identifiers. |
| `input.cloudevents` | Normalized attributes plus `data` for CloudEvents; `null` otherwise. |

The filter can reject on key or headers before payload decoding. After decoding, it can reject on payload, metadata, or CloudEvents. `input.cloudevents.data` is always the normalized event data; `payload_mode` changes only `trigger.payload`, not this filter view. The Kafka view is documented in the [Kafka adapter](kafka.md).

For EventStreams, a `no_match` or `evaluation_error` skips the record without an Execution lookup or Temporal call. A filter does not retry the record and does not replace payload schema validation. A matching record still goes through schema validation.

## Security

- The engine evaluates only the supplied `input` and standard CEL functions. It performs no network, file, or database access.
- Error results and validation problems contain only stable codes and safe locations. They omit expression text and input values.
- Missing fields map to `no_match` by policy. All other unrecognized failures map to `evaluation_error`, never to `match`.
- The test endpoint does not persist the expression or input.

## Related documentation

- [EventStreams](eventstreams.md) — shared event contract and delivery model
- [Kafka adapter](kafka.md) — Kafka filter input view and subscription behavior
- [Expression system](workflow-engine/expression-system.md) — template and namespace syntax used by workflow steps
