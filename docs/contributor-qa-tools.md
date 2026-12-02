# Contributor QA tools

This prototype packages Syn and two shared QA skills for local Syntara
contributors. It does not add agent hooks or private settings. The skills ask
which sources to use, inspect the tools and resources available in the active
session, and preserve each source's identity, retrieval status, contribution,
and coverage gaps. QA runs stay local unless the user selects and authorizes
specific publication destinations.

## Install

Syn requires Node 24, `uv`, `make`, Git, Podman with a machine, and libmagic.
The runtime is supported on macOS because it uses a Podman machine. The QA
tooling requires Node 22.13 or newer and the supported TypeScript toolchain.

The supported installation path is the repository root:

```sh
make install
npm ci --prefix packages
```

`make install` installs the backend, frontend, and repository scripts.
`npm ci --prefix packages` installs the Syn and QA tooling workspace from its
root, like any other npm workspace. To install only the tooling, run that
command on its own.

Run the repository Syn CLI through Make and pass its arguments with `ARGS`:

```sh
make syn ARGS="doctor"
make syn ARGS="status --json"
make syn ARGS="start"
```

`make syn` runs the checkout's own `packages/syn` against the current directory.
It requires Node 24 to be active and `npm ci --prefix packages` to have run. An
installed global `syn` command is separate and is not used by this target.

Run the QA tools through their npm scripts:

```sh
npm --prefix packages/skill-tools run -s qa-plan -- validate --input <plan.json>
npm --prefix packages/skill-tools run -s qa-run -- serve <plan.json> <local-app-url>
npm --prefix packages/skill-tools run -s qa-run -- browser <shared-view-origin> <local-app-origin>
npm --prefix packages/skill-tools run -s qa-run -- login-handoff --repo <checkout> --expected-branch <branch> --origin <url>
```

Do not invoke the TypeScript sources or internal `.mjs` files directly.

Validate and render a local plan with:

```sh
npm --prefix packages/skill-tools run -s qa-plan -- validate --input packages/skill-tools/examples/qa-plan-multiple-sources.json
npm --prefix packages/skill-tools run -s qa-plan -- render --input packages/skill-tools/examples/qa-plan-multiple-sources.json --output ./qa-plan-preview.html
```

Run package checks with:

```sh
npm run check --prefix packages/syn
npm run check --prefix packages/skill-tools
python3 -m unittest discover -s .agents/skills/qa-test-plan/tests -p 'test_*.py'
```

The `qa-plan-preview.html` output above is disposable validation output. Do
not put credentials or private source configuration in committed examples.

## Syn and the existing Compose workflow

Syn remains the maintained local runtime. It identifies an instance by the
real checkout path and branch and owns only its recorded processes and
labelled resources. The default state directory is `~/.local/state/syn`.
`SYN_STATE_DIR` overrides the state root and `SYN_PODMAN_MACHINE` selects the
Podman machine. Instance identifiers and resource names use the `syn` prefix.

Syn can coexist with the existing Compose workflow on the same Podman machine.
Its per-checkout ports and data are isolated. Do not stop unrelated services
or use Compose teardown as a Syn setup step. When shared service configuration
changes while another Syn instance is running, Syn keeps the shared service
and reports the difference rather than interrupting the other instance.
Lifecycle commands operate on Syn-owned records and resources. Review their
target and help before use; no cleanup is required to install or check the
packages.

Execution Plane provisioning is outside Syn's supported runtime. Supply it
separately and record its readiness as a QA prerequisite.

## State and data

QA run state is scoped to the checkout. By default it lives under
`<git-common-dir>/qa-runs/<repo>/<PR>/<run-id>/` (normally
`.git/qa-runs/...`). Keeping it inside the Git directory means it is never
committed and is not removed by `git clean`. Set `QA_RUN_STATE_DIR` to use a
different root.

Syn state is different. Syn manages shared containers, databases, and multiple
worktrees, so its records, logs, and lifecycle journal belong to the user, not
one checkout. They live under `~/.local/state/syn/` and can be moved with
`SYN_STATE_DIR` or `XDG_STATE_HOME`.

## QA source and publication behavior

At invocation, select the source list with the user. Sources can include
pull-request metadata and diffs, issue records, documents, and any configured
session tool or resource that is actually available and authorized. Do not
assume access from a server label. If a selected source cannot be retrieved,
retain it with `partial`, `blocked`, `unavailable`, or `unknown` status and
record the resulting coverage gap. Do not infer criteria from missing
evidence.

The sample multi-source plan demonstrates a complete diff source, a partial
record source, an unavailable resource, an access-blocked document, and an
uncertain tool result. It contains synthetic identities and no credentials or
product-specific requirements. Real fixture
seeding should be designed from the current Syntara schema and feature needs;
the prototype does not ship issue-specific seed fixtures.

When the diff is the only selected source, the plan can still include useful
regression checks inferred from the changed behavior. The plan labels these
`inferred-from-diff`; they are not formal acceptance criteria and do not fill
a gap for another requested source.

Runs create a local report bundle. A pull-request comment or another external
destination is a separate user choice. Before any write, verify the exact
target and pull-request head, show the prepared content, and obtain the
required user approval. Reconcile an uncertain write at its original target
before retrying, then read the result back. Report partial and blocked
publication without implying completion. The run distinguishes local-only,
not-started, complete, partial, blocked, and unknown outcomes across the
selected target set.

Credentials, machine-local settings, and source-specific configuration stay
outside this repository. Shared skill documents under `.agents/skills/` must
meet the public agent policy and receive the review assigned in `CODEOWNERS`.
Confirm ownership and redistribution rights for copied code before proposing
it for upstream inclusion.

## Validation limits

The package checks and fixture regressions do not establish full-engine
readiness. Complete a real-engine start, readiness, and stop qualification on a
prepared macOS machine with Podman before claiming that the runtime is ready.
Keep fixture evidence separate from real-engine evidence. Do not use broad
prune, nuke, or Podman store resets to qualify the source.

Record the real-engine qualification separately from the mocked package tests:

```sh
make syn ARGS="doctor"
make syn ARGS="start"
make syn ARGS="status --json"
make syn ARGS="stop"
```

An out-of-sync Podman VM clock, an absent shared service, or an access-layer
error is an environment blocker, not a runtime pass.
