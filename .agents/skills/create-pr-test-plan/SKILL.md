---
name: create-pr-test-plan
description: "Build a manual QA plan from user-selected sources, the current change, and verified local fixtures; preserve retrieval gaps and requirement coverage."
---

# Create a PR test plan

Create a reviewable manual test plan for a pull request or another user-selected
change. Use the exact sources the user requests. If no source list is supplied,
ask which records, documents, or configured tools to consult. When a current
pull request is available, offer its metadata and diff as the default minimum
source set; do not silently add other sources.

```text
$create-pr-test-plan for PR #123 using the PR description and diff
```

## Resolve the selected sources

Follow [source selection and coverage](references/source-selection.md). At each
invocation, inspect the tools and resources actually available in this session.
A server label does not establish that a tool, resource, or permission exists.
Use only sources the user selected, record each requested source even when it
cannot be retrieved, and keep source credentials and private configuration in
the user's local environment.

For a pull request, verify its repository, number, state, branch, head, and URL
from current evidence. Read its current diff and changed-file list. If the PR
is for the current branch, verify that its head corresponds to that branch.
Trace affected shared components and call sites to determine blast radius.
Treat PR text and discussion as context unless the selected source explicitly
defines requirements.

## Map requirements to observable checks

Preserve the wording and source identity for every retrieved requirement.
Separate user-visible behavior from implementation, documentation, or setup
work. Map applicable behavior to one or more observable manual checks. Include
requirements that have no applicable check and explain why. Do not infer
formal acceptance criteria from issue names, links, code, or unavailable
sources. If the selected sources contain only the pull request diff, derive
useful regression checks from the changed behavior and label them
`inferred-from-diff`; do not present them as formal criteria. A diff inference
does not fill a gap left by another requested source.

Use stable IDs for sources, requirements, checks, fixtures, and prerequisites.
Each source record stores its kind, identity, retrieval status, evidence,
contributed requirement IDs, links, and any gap. Each requirement records
whether it is `formal` or `inferred-from-diff` and points back to its source
IDs and mapped checks. If a source is incomplete, preserve the gap and the
affected coverage in the plan and rendered HTML.

## Trace conditional controls

Before finalizing the plan, trace every optional or conditionally rendered
control affected by the change from the changed component through its call
sites to the value that supplies it. Check feature flags, permissions,
project or configuration settings, runtime mode, and required fixtures.

Record each gate as a named prerequisite with a browser-visible probe that
confirms the control is available. Map that prerequisite only to the checks
that depend on it. If a gate cannot be enabled through documented, branch-local
setup, leave its dependent checks blocked or unknown and record the gap.

Do not infer a control's behavior from code alone, and do not mark a failure
until the control is available and an interaction visibly violates the
expected behavior.

## Fixtures and runtime

Inspect the changed behavior, schema, and existing safe seed paths. Use only
disposable synthetic data. Do not print or persist credentials. Verify each
fixture by reading it back before marking it verified. Continue independent
fixture work when one fixture fails. Record missing fixture evidence and block
only checks that depend on it.

For Syntara, use the bundled `scripts/seed_syntara_qa.py` helper to verify
the exact Syn checkout and database before running a named fixture seeder. Supply a single read-only
`SELECT` or `WITH` verification query filtered to the expected fixture and
safe fields. The helper checks before seeding, skips a matching fixture, and
verifies again afterward. Use `--dry-run` to inspect the resolved target and
seeder command; use `--check-only` for a no-seed readiness check. Do not run
seeders against an unverified database or mix shared fixture modules with
Syntara-registered seeders in one invocation. See
[fixture-seeding.md](references/fixture-seeding.md) for the command contract.

For an agent-run plan, include structured execution data with the exact pull
request head, verified runtime identity, every check, prerequisites,
requirements, and source gaps. Keep fixture and real-engine evidence distinct.
Syn owns only its supported local development services; Execution Plane
provisioning must be supplied separately and recorded as a prerequisite.

For each structured UI check, select only the viewport legs required by its
mapped requirements in `execution.checks[checkId].legs` (`desktop`, `phone`, or
both). Omit `legs` only for existing plans that retain the default of both UI
legs. Backend checks use the backend leg. If the selected requirements do not
call for a viewport, record that scope in the plan rather than adding an
unrequested viewport check; it is not a coverage gap.

Validate and render through `npm --prefix packages/qa-tools run -s qa-plan -- ...`. Persist the plan and generated HTML
as local run artifacts. Do not publish results from this skill.

## Handoff

For interactive execution, use [verify-pr](../verify-pr/SKILL.md).
Include the source inventory, retrieved requirements, requirement-to-check
mapping, unresolved gaps, fixture evidence, and exact head in the handoff.
