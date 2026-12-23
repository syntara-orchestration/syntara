# EP facade read-query contract

The Syntara facade forwards these list requests to the independent EP service:

| Syntara path | EP path |
|---|---|
| `/api/execution_plane/v1/work_items` | `/v1/work-items` |
| `/api/execution_plane/v1/execution_targets` | `/v1/execution-targets` |

Both accept `limit` (default 20, maximum 100), `cursor`, `sort`, and `include_total`.
An omitted sort stays omitted: EP defaults work items to newest first and targets
to oldest first. Cursors are opaque; Syntara forwards them without decoding or rebuilding
next/prev tokens. Keep the same filters, sort, and page size during navigation.

Filtering uses Syntara/EP bracket syntax, including `id[in]=<uuid1>,<uuid2>`,
`name[contains]=worker`, `enabled=false`, `created_at[gte]=2025-06-01`, and
`claimed_at[isnull]=true`. Targets also support `labels[env]=prod` and label-key
existence checks such as `labels[env]=`. Empty filter values and commas survive
forwarding. EP owns the field/operator allowlists and typed value validation;
unknown filters reach EP and its HTTP 422 response is returned to the Syntara caller.

Syntara validates the page envelope and its curated resource models. It preserves
`next`, `prev`, and `total` from EP, including filtered totals, rather than deriving
navigation or counting resources locally. Invalid JSON/envelopes/resources and
internal service authentication/endpoint failures produce HTTP 502; connectivity
failures, rate limits, and EP server errors produce HTTP 503.

Example requests (substitute UUIDs and URL-encode query values):

```text
GET /api/execution_plane/v1/work_items?id[in]=<uuid1>,<uuid2>&include_total=true
GET /api/execution_plane/v1/work_items?status[in]=pending,failed&claimed_at[isnull]=true
GET /api/execution_plane/v1/execution_targets?labels[env]=prod&enabled=true&sort=name&limit=2
GET /api/execution_plane/v1/execution_targets?labels[env]=prod&enabled=true&sort=name&limit=2&cursor=<next-or-prev-token>
```

Syntara authorizes each list request with its normal system-scoped permissions:
`execution_target:read` for targets and `work_item:read` for work items. These
permissions grant access to the EP inventory across projects. Project roles do
not grant access, and query filters (including `runtime_context[project_id]`)
never establish authorization. A denied request returns 403 before contacting EP.

EP also has a cluster list, but this Syntara router currently exposes only
work items and execution targets. No cluster list route is introduced here.
