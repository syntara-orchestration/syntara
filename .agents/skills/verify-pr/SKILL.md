---
name: verify-pr
description: "Execute a user-selected, source-tracked QA plan in an isolated local browser, review findings, and publish only to destinations the user selects."
---

# Verify a pull request

Run the current pull request or one the user identifies:

```text
$verify-pr
$verify-pr 123
$verify-pr 123 --local-only
```

Local-only execution is the default. A publication destination must be named
separately by the user. A GitHub report can be selected independently of any
other configured destination. Do not assume that tools or permissions exist;
inspect the current session's actual tools and resources before retrieval or
publication.

## 1. Verify the target and prepare the plan

With no target argument, resolve the open pull request for the current branch
from current repository evidence. Require the pull request branch to match the
checked-out branch and record the full current head. If there is no unambiguous
open pull request, ask for its number or URL and stop before changing local
application state.

Follow [create-pr-test-plan](../create-pr-test-plan/SKILL.md) to collect the
user-selected source list, requirements, fixture evidence, and source coverage.
Preserve unavailable sources and resulting coverage gaps. Do not treat missing
requirements as complete. Build the versioned execution packet in
[run-record.md](references/run-record.md).

Verify the Syntara checkout, branch, runtime mode, process, origin, and exact
pull request head before using a local app. Syn manages its supported local
development services; it does not provision Execution Plane. Keep those
fixtures or services explicitly blocked until they are independently provided.

## 2. Execute in an isolated local view

Use a fresh isolated browser process or context, never the user's everyday
profile or an unrelated tab. Give the user the live plan's `/watch` URL; the
user opens it in their own local browser. A separate CUA or visible-browser
integration is optional. If it reports `browser access host is unavailable` or
cannot reach `127.0.0.1` on this machine, record that as an integration
limitation and continue with the isolated controller; do not mark checks
blocked and do not wait for the visible service. Follow
[browser-session.md](references/browser-session.md) and
[agent-run.md](references/agent-run.md) for interaction, evidence, verdicts,
and review.

Record each check as `pass`, `fail`, `blocked`, or `needs-human` with the
observed result. Capture relevant evidence for every selected desktop, phone,
or backend leg in the structured plan. A CSS-only viewport resize does not
establish mobile-device behavior.
Record source IDs and requirement coverage in the structured run. Preserve
completed checkpoints if a later source, fixture, browser, or service fails.

Before export, review all blocked and needs-human findings with a fresh look.
Audit every retrieved requirement and every source gap. Re-read the pull
request head and runtime identity before resuming a saved run. Keep the run
local if a coverage gap or target mismatch remains unresolved.

## 3. Keep publication separate

Create and inspect the local report bundle first. If the user selected no
destination, finish as `local-only` and do not perform an external write.
Otherwise, resolve every selected destination to an actual tool and exact
target. Ask for user approval before a write unless the user already authorized
that specific destination and result. Get explicit approval for any non-pass
finding or unresolved source/coverage gap before a full-flow write.

Before each write, recheck the destination identity, pull request URL, branch,
and exact head. Record the full selected target set against the exported bundle
before the first write, then record each attempted target and receipt. If the
result is uncertain, reconcile it at that target before retrying. Read back
every write and verify its run ID, target, head, and content. Report
`local-only`, `not-started`, `complete`, `partial`, `blocked`, or `unknown`
from the selected targets and observed receipts; never infer a successful
write from a timeout or missing error.

Follow [publication.md](references/publication.md) for target checks,
approval, reconciliation, and readback. Never copy credentials into the
repository or run artifacts. Use only the selected configured integration for
each destination.
