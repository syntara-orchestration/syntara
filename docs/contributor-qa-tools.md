# Contributor QA tools

Syn and the QA tooling are local contributor tools. They run isolated Syntara
instances and produce source-tracked QA plans and local run artifacts. This
page covers installation, entry points, and local state. For source selection,
plan structure, evidence, review, and publication, use the `qa-test-plan` and
`qa-pr-run` skills.

## Install

Syn requires Node 24, `uv`, `make`, Git, Podman with a machine, and libmagic.
The runtime is supported on macOS because it uses a Podman machine. The QA
tooling requires Node 22.13 or newer and the supported TypeScript toolchain.

From the repository root:

```sh
make install
npm ci --prefix packages
```

`make install` installs the backend, frontend, and repository scripts.
`npm ci --prefix packages` installs the Syn and QA tooling workspace from its
root, like any other npm workspace.

## Run

Syn:

```sh
make syn ARGS="doctor"
make syn ARGS="status --json"
make syn ARGS="start"
```

QA plan and run tooling:

```sh
npm --prefix packages/skill-tools run -s qa-plan -- validate --input <plan.json>
npm --prefix packages/skill-tools run -s qa-plan -- render --input <plan.json> --output ./qa-plan-preview.html
npm --prefix packages/skill-tools run -s qa-run -- serve <plan.json> <local-app-url>
npm --prefix packages/skill-tools run -s qa-run -- browser <shared-view-origin> <local-app-origin>
npm --prefix packages/skill-tools run -s qa-run -- login-handoff --repo <checkout> --expected-branch <branch> --origin <url>
```

`make syn` runs the checkout's own `packages/syn` against the current
directory. It requires Node 24 to be active and `npm ci --prefix packages` to
have run. An installed global `syn` command is separate and is not used by this
target.

`qa-plan-preview.html` is disposable validation output. Do not put credentials
or private source configuration in committed examples.

## Checks

```sh
npm --prefix packages/syn run check
npm --prefix packages/skill-tools run check
python3 -m unittest discover -s .agents/skills/qa-test-plan/tests -p 'test_*.py'
```

Each package `check` runs ESLint, TypeScript, knip, and the package tests. CI
runs the same checks plus the Python bridge tests.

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

## Workflow details

The skills own the detailed workflow:

- `qa-test-plan` selects sources, records retrieval gaps, maps requirements to
  checks, and validates the plan.
- `qa-pr-run` executes the plan in an isolated local browser, records evidence
  and verdicts, and keeps publication separate and user-selected.

Do not create or delete shared data to make a check pass. Keep credentials,
cookies, tokens, and private configuration out of the repository and run
artifacts.

## Validation limits

Package checks and fixture regressions do not establish full-engine readiness.
Complete a real-engine start, readiness, and stop qualification on a prepared
macOS machine with Podman before claiming the runtime is ready. Keep fixture
evidence separate from real-engine evidence. Do not use broad prune, nuke, or
Podman store resets to qualify the source.

Record the real-engine qualification separately from the mocked package tests:

```sh
make syn ARGS="doctor"
make syn ARGS="start"
make syn ARGS="status --json"
make syn ARGS="stop"
```

An out-of-sync Podman VM clock, an absent shared service, or an access-layer
error is an environment blocker, not a runtime pass.
