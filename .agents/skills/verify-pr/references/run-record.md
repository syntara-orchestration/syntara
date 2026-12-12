# Structured run record

Use the version 2 schemas in
[qa-run-contracts.ts](../../../../packages/qa-tools/src/qa-run/contracts.ts)
and the plan schema in
[qa-plan.ts](../../../../packages/qa-tools/src/qa-plan/plan.ts).

## Prepare and start

Add `execution` to the version 2 plan JSON for a full QA run:

- `schemaVersion: 2`. Set `runtime` to the full PR `headSha`, a stable
  `identity` for the verified local runtime, and concise `evidence` linking the
  running UI and API to that head and instance. Use an identity that changes
  if the effective target changes, such as the app's commit/build identity
  plus instance and mode. Check HTTP readiness independently.
- `checks` is a map from each stable check ID to `{ "kind": "ui",
  "prerequisites": ["fixture-id"], "legs": ["desktop"] }`. Select only
  the required `desktop` and/or `phone` legs for each UI check. Omit `legs` in
  an existing plan to retain its compatible default of both UI legs. Use
  `backend` for checks with no viewport; include a persisted fixture's ID on
  each check that needs it.
- `prerequisites` maps each ID to `{ "probe": "How to verify readiness" }`.
- A prerequisite that gates an optional or conditional control must name the
  feature flag, permission, configuration value, runtime mode, or fixture and a
  browser-visible probe. Map it only to dependent checks. If it is unavailable,
  record `blocked` or `unknown`, not a failed interaction.
  Keep shared fixture, browser-access, persistence, and service gates scoped
  to their dependent checks.
- `requirements` maps each retrieved criterion ID to
  `{ "text": "...", "basis": "formal", "sourceIds": ["source-id"],
  "checkIds": [...] }`. Use `formal` for explicit selected-source criteria and
  `inferred-from-diff` for regression behavior inferred from changed code. Use
  the same IDs in the checks' `criteriaMapping`. Include requirements with
  zero mapped checks. Keep `sourceIds` consistent with the plan's source records.
- `sources` on the plan records every source the user selected: its stable ID,
  kind, exact identity, retrieval status, evidence, contributed requirement
  IDs, links, and gap. Every non-complete source must also have one
  `sourceGaps` entry with the matching `sourceId` and reason. Do not create
  requirements from a source that could not be read.

Audit the scope before launch while checks can still be added to the plan.
Use the current, verified runtime identity in the command:

```sh
QA_RUN_RUNTIME_IDENTITY='<verified identity>' \
  npm --prefix packages/qa-tools run -s qa-run -- serve <plan.json> <local-app-url>
```

The startup output gives the run directory and `/watch` URL. Runs are scoped
to the checkout: by default they live under
`<git-common-dir>/qa-runs/<repo>/<PR>/<run-id>/` (normally
`.git/qa-runs/<repo>/<PR>/<run-id>/`), so they are never committed and survive
`git clean`. Set `QA_RUN_STATE_DIR` to use another root.

## Record evidence

Read the current status at `GET /run`. Send JSON events to
`POST /run/events` using the printed loopback origin:

```sh
curl -sS -w '\nHTTP %{http_code}\n' -H "Origin: ${qa_run_origin}" \
  -H 'Content-Type: application/json' --data-binary @event.json \
  "${qa_run_origin}/run/events"
```

- **Prerequisite.** Send `{"type":"prerequisite","id":"worker","outcome":"blocked","evidence":"Observed ..."}`.
  Supported outcomes are `ready`, `blocked`, and `unknown`. Use the
  authenticated browser path when the check depends on it. The server
  derives blocked legs for failed dependencies. A new probe for a dependency
  invalidates its previous dependent results and reviews. Preserve unrelated
  checks and reuse a single probe for each shared dependency.
- **Result.** Use the browser controller's structured `mark` operation. Use
  `capture` or `videoStop` with the same stable `checkId` and include returned
  media IDs in the corresponding result. If the controller is unavailable
  after startup, a local `result` event can describe an unrun
  `blocked` or `needs-human` leg with `viewport: null`, an observation,
  and `evidenceIds: []`. Record unprobed shared gates as `unknown` where
  their absence is the cause. Backend results also use `viewport: null`.
- **Review.** Send a `review` event with `reviewer` (`independent` or
  `execution-agent`), `reason`, a nonempty list of `probes`, and
  `findings` containing the remaining `{checkId, leg, verdict, observation}`
  objects from `/run`. Group legs that share the same root cause. Record any
  changed result first, then review remaining blockers.
- **Coverage.** Send a `coverage` event for each `requirementId`. Supply one
  `decision`: `{"kind":"checks","checkIds":[...],"evidence":"The reload assertion verifies ..."}`,
  `{"kind":"ci","headSha":"...","jobUrl":"https://...","assertion":"The passing test verifies ..."}`,
  or `{"kind":"gap","reason":"..."}`. A green CI job needs an inspected
  assertion for this criterion. If a mapped check could cover a gap with a
  targeted probe, amend the observation after performing the probe and
  record the new mapping. If the probe needs a new scenario, submit one
  `supplement` event per requirement with the `requirementId`, new `check`
  in the plan's check format, its `kind`, and its declared `prerequisites`.
  Map the new check to that requirement alone. The viewer adds it to
  **Coverage follow-ups** and the journal preserves it across resume.
  Execute the new check and audit the criterion again. If a safe follow-up
  is unavailable, record the gap with its reason.
- **Timing.** The controller records browser and evidence operation durations
  automatically. For context, environment, fixtures, login, review, human
  approval, publication, or retries outside the controller, capture the UTC
  start/end around the actual work. Post completed intervals, including
  pre-server phases, as `{"type":"timing","phase":"fixtures","operation":"probe","startedAt":"2026-01-01T00:00:00Z","endedAt":"2026-01-01T00:00:02Z","durationMs":2000,"outcome":"ok"}`.
  Use monotonic elapsed time when the operation can measure it. Supported
  outcomes include `error`, `timeout`, and `retry`. Keep private values
  out of all events. Read `/run/summary` after export or final publication to
  refresh `summary.json` and report the phase breakdown and approval wait.

The ZIP manifest includes the audited results, prerequisites, and review.
The timing journal stays local so timings can include publication readback.
The summary reports overlapping measured work and approval wait separately.

## Resume or finish publication

Re-read the current PR head and verify the runtime and local target again.
Use the same URL and the original input, available as `plan.json` in the saved run directory:

```sh
QA_RUN_RUNTIME_IDENTITY='<freshly verified identity>' \
  npm --prefix packages/qa-tools run -s qa-run -- serve <plan.json> <local-app-url> \
  --resume <run-directory>
```

Inspect `/run` for completed legs and the last verified publication receipts.
Start a fresh browser, authenticate, and verify stateful prerequisites before
resuming their pending checks. If a dependency changed, record its new result.
Keep ongoing correction and retest work in the same run until a write attempt
freezes the exported evidence. An active writer holds a kernel lock tied to the
canonical run directory. It releases automatically when the process exits;
legacy PID lock files from older runs are checked and cleared when stale during
resume.

Before any authorized publication, record one `publication-selection` event
containing every destination selected for the exported `bundleSha256` from
`/run`, each with a stable `targetId` and human-readable `targetIdentity`.
Record no selection event for a local-only run. The selection event makes
unattempted selected destinations visible in the publication status. Then,
before each authorized write, record a `publication` event with the selected
`targetId`, matching `targetIdentity`, the same bundle digest, and
`result: {"outcome":"unknown","evidence":"Starting the authorized write"}`.
The target ID is an identifier for the exact user-selected destination. Keep
the same ID and identity when recording its verified or unresolved receipt.
There is no built-in destination list. Check that each event POST returned HTTP
200 and echoed the accepted event before performing the external write. If it
returns an error, inspect the response body, correct the event against the
schema, and do not proceed with the external write until the attempt is
accepted. Avoid `curl -f` by itself here because it can hide the validation
response body.
Update the event with a read-back `verified` result, including the
`remoteId` and `evidence`, or report it `blocked` or `unknown` with the
reason. For a pull request comment, compare the stored Markdown content and
also open the pull request and inspect the rendered comment for formatting and
content. Record both the content readback and rendered-comment inspection in
the verification evidence. Resume only after reconciling uncertain targets at
their destinations.
When there are no destination receipts, publication status is `local-only`.
Readiness and a matching bundle hash identify the artifact; write authorization
comes from the user request and explicit findings approval where applicable.
