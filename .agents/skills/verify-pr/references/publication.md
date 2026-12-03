# Optional report publication

## Select destination and get approval

The run remains local unless the user selects a destination. A pull request
comment is one possible destination and can be selected independently of other
configured tools. At the time of publication, inspect the actual tool registry
and permissions. Resolve each selected destination to its exact target and
supported write and readback operations. Do not infer capabilities from a
server name or substitute a different destination when a requested one is
unavailable.

Before the first external write, show the user the complete report or comment,
target identity, exact pull request URL and head, and unresolved findings or
coverage gaps. Obtain explicit approval unless the user already authorized
this specific write and result. Non-pass findings and unresolved coverage gaps
need explicit approval before a full-flow write. If the user challenges a verdict, compare it
with the plan, selected source evidence, PR implementation, and observed
behavior. Resolve the finding or preserve the dispute as `needs-human`; then
regenerate and inspect the local bundle before asking for approval again.

## Recheck and write

Once the user has selected all destinations, record one
`publication-selection` event for the exact exported bundle. Include each
target's stable ID and identity. If no destination was selected, leave the run
local and record no selection event. The selection lets the run distinguish
unattempted destinations from a completed publication.

For each destination, bind the write to freshly verified state:

- Confirm the target's stable identity and current permissions.
- Confirm the pull request URL, branch, and full head SHA still match the plan.
- Confirm the run ID, result counts, source coverage, and bundle digest.
- Confirm the approved report is the content that will be written.

Use only a selected, configured tool. Do not print or copy credentials into
the repository, the plan, or the run bundle. Avoid raw HTTP or another
credential path when the selected integration does not expose the required
operation.

Record the target ID, target identity, bundle digest, and initial outcome as
`unknown` before performing the write. When the tool returns, record a receipt
with its remote ID and evidence. Read the target back and compare the stored
content, run ID, pull request URL, exact head, and result counts. Mark it
`verified` only after that readback matches. For a pull request comment,
inspect the comment as rendered on the pull request after reading back its
stored Markdown. Confirm that the rendered bullets, links, and line breaks are
intact as well as the run ID, pull request URL, exact head, and result counts.

## Reconcile uncertain writes

If the write times out, loses its response, or returns an ambiguous error,
leave the receipt `unknown`. Search or read the exact destination using the
run ID and target identity before retrying. If the write already landed, verify
it and record the readback. If it did not land and the same target remains
authorized, retry once and read back again. If the outcome cannot be
determined, keep it `unknown` and report the evidence.

Keep receipts per selected destination. Report `complete` only when every
selected destination is verified. Report `not-started` when destinations were
selected but no write was attempted, `partial` when only some selected targets
have receipts or a mix of success and failure remains, and `blocked` when all
attempted writes are blocked. Any unresolved uncertain receipt keeps the
overall outcome `unknown`. With no selected destination, the outcome is
`local-only`. Never describe an unverified write as published.

Do not attach binary archives to a destination unless its selected tool
explicitly supports that operation and the user approved it. Keep the local
bundle when a destination cannot accept it, and report that limitation without
substituting another destination.
