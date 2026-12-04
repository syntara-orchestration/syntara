# Contributing

This is a monorepo with two components. General guidelines apply to both; component-specific details are in their respective CONTRIBUTING files:

- **Backend**: [Backend contributor guide](backend-contributing.md)
- **Frontend**: [Frontend contributor guide](frontend-contributing.md)

How maintainers evaluate, accept, and maintain external contributions (including
what is in or out of scope for custom node types and custom agents) is documented
in [GOVERNANCE.md](https://github.com/syntara-orchestration/syntara/blob/devel/GOVERNANCE.md).

## Prerequisites

- **Python 3.12+** and [uv](https://docs.astral.sh/uv/)
- **Node.js 22+** and npm
- **Podman** or Docker
- **Make**

## Development Setup

```bash
make setup      # First-time: install deps, generate secrets + TLS certs, build images, start services, run migrations, seed DB
make dev        # Start backend API (port 8000) + frontend dev server (port 5173)
```

## Syn and QA tooling

The private workspace under `packages/` provides the Syn lifecycle CLI and QA
plan/run commands. It supports Node.js `>=22.13.0 <25` (including Node 24).
Syn also needs `uv`, Git, Make, Podman with a machine, and libmagic on macOS.
QA run export requires `zip`. Encoding video evidence requires `ffmpeg`.
`make install` installs the tooling workspace. To install just this workspace
from the repository root, run:

```bash
npm ci --prefix packages
```

Run Syn with `make syn ARGS="doctor"` or `make syn ARGS="status --json"`.
Validate a plan with
`npm --prefix packages/qa-tools run -s qa-plan -- validate --input <plan.json>`.
Use `npm --prefix packages run check` for package checks and
`python3 -m unittest discover -s .agents/skills/create-pr-test-plan/tests -p 'test_*.py'`
for the Python QA seeder unit tests. The `create-pr-test-plan` and `verify-pr` skills
cover the full workflow.

Run `make format` to apply the repository's formatters. The frontend, GitHub
scripts, and tooling use `@syntara/prettier-config` from
`frontend/config/prettier/`.

QA run records normally live under `.git/qa-runs/` and can be redirected with
`QA_RUN_STATE_DIR`. Syn's shared lifecycle state lives under
`~/.local/state/syn/` and can be redirected with `SYN_STATE_DIR` or
`XDG_STATE_HOME`. Package checks and fixture tests do not qualify a real Podman
engine. On a prepared macOS machine, run `make syn ARGS="doctor"`,
`make syn ARGS="start"`, `make syn ARGS="status --json"`, and
`make syn ARGS="stop"` before claiming real-engine readiness.

## Running Tests

```bash
make test       # Run backend + frontend unit tests
make test-all   # Run all tests including integration (requires running services)
```

See the [backend contributor guide](backend-contributing.md) and [frontend contributor guide](frontend-contributing.md) for component-specific test commands and options.

## AI Contributions

AI-assisted contributions are welcome and held to the same review and quality standards as any other contribution. Contributors take full responsibility for AI-assisted work and MUST disclose significant use of AI tools via a commit trailer, for example: `Assisted-by: Opus 4.6`. Grammar and stylistic corrections do not need disclosure.

See [AI_POLICY.md](https://github.com/syntara-orchestration/syntara/blob/devel/.github/AI_POLICY.md) for the full policy.

## Submitting a PR

1. [Fork the repository](https://github.com/syntara-orchestration/syntara/fork)
2. Create a feature branch from `devel`
3. Make your changes and ensure all checks pass:
   ```bash
   make format     # Format both codebases
   make lint       # Lint both codebases
   make test       # Run all tests
   make typecheck  # Type-check both codebases
   ```
4. Open a pull request targeting `devel` — the PR template will guide you through the checklist
5. Link any related issues in the PR description

If your PR addresses a Jira work item, reference its key in the PR description
(e.g. `Related to AAP-12345`). Use the plain key only, not a Jira URL. PRs that
don't reference a Jira work item are considered community contributions and
should have the `community` label. Please add it, or ask a maintainer to add it
if you don't have permission to manage labels.

Note: We're currently focusing on bug fixes and active roadmap items, so we aren't accepting out-of-scope feature PRs at this time. We welcome your ideas via [GitHub Discussions](https://github.com/orgs/syntara-orchestration/discussions)
We warmly welcome bug fixes and appreciate your support.

## CI Checks

Pull requests to `devel` run **GitHub Actions** and **Konflux**. Both are
expected to pass on this repository. Prefer reproducing GitHub Actions
failures locally with `make format`, `make lint`, `make test`, and
`make typecheck` (plus component docs linked above).

If a known flaky test is blocking a pipeline, see the [test quarantine
workflow](ci/test-quarantine.md) for the request process.

Branch protection is gated by **`(Backend) Required Checks`** and
**`(Frontend) Required Checks`**. Those jobs pass when their dependencies
succeed or are skipped (for example, doc-only PRs). Individual job names
below are what you will see on the PR checks list.

### GitHub Actions

Shared across the monorepo:

| Check | What it covers |
| --- | --- |
| `Pre-commit` | Formatting and pre-commit hooks |
| `Check Contract Drift` | Frontend TypeScript contracts stay in sync with backend OpenAPI |

Backend (when `backend/` changes; aggregated by `(Backend) Required Checks`):

| Check | What it covers |
| --- | --- |
| `(Backend) API Spec Validation` | OpenAPI sub-spec syntax |
| `(Backend) API Spec Bundle` | Bundled OpenAPI / CLI `openapi.yaml` sync |
| `(Backend) API Spec Drift` | Spec matches implementation |
| `(Backend) Generate API Client` | Generated Python client is committed |
| `(Backend) Check API Paths` | Snake_case API paths |
| `(Backend) Check Dead Code` | Vulture |
| `(Backend) Check Import Cycles` | Import cycle detection |
| `(Backend) Check Orphan Modules` | Orphan module detection |
| `(Backend) Check OpenAPI Breaking Changes` | Breaking OpenAPI diffs vs `devel` |
| `(Backend) Verify Test Structure` | Test layout matches source |
| `(Backend) mypy` | Type checking |
| `(Backend) Unit Tests` | Unit tests |
| `(Backend) CLI Tests` | CLI tests |
| `(Backend) Integration Tests` | Integration tests (needs services) |
| `(Backend) Test Podman Compose E2E` | Compose-based backend E2E |
| `(Backend) Shared Checks Gate` | Waits on shared jobs such as `Pre-commit` |
| Backend Snyk SAST / SCA jobs | Vulnerability scanning (needs `SNYK_TOKEN`) |

Frontend (when `frontend/` or `backend/` changes — backend so the UI is
checked when the API changes; aggregated by `(Frontend) Required Checks`):

| Check | What it covers |
| --- | --- |
| `(Frontend) Generate Contracts` | Regenerated contracts when needed |
| `(Frontend) Checks` | Lint / typecheck / static analysis |
| `(Frontend) Unit Tests` | Unit tests (sharded) |
| `(Frontend) Route Baseline` | Committed UI route manifest matches the current route sources; enforced by the required-check aggregate |
| `(Frontend) Coverage Report` | Coverage merge/report |
| `(Frontend) Storybook Build` | Storybook build |
| `(Frontend) Test Container Build` | UI / mock-API image build (no push) |
| `(Frontend) Test Podman Compose E2E` | Compose-based frontend E2E |
| `(Frontend) Shared Checks Gate` | Waits on shared jobs such as `Pre-commit` |

SonarCloud analysis also runs on PRs for visibility; it is informational and does not block the Required Checks gates by itself.

### Konflux Checks

These include Konflux Pipelines-as-Code definitions under `.tekton/`.
Konflux pipeline secrets are handled inside the pipeline.

| Check | What it covers |
| --- | --- |
| `(Backend) Konflux Gate` / `(Frontend) Konflux Gate` | Waits for Konflux build + Conforma on the PR |
| `Konflux kflux-prd-rh03 / ansible-automation-orchestrator-*-devel-on-pull-request` | Konflux container build for backend or UI |
| `Red Hat Konflux / conforma-on-pull-request-devel / …` | Conforma policy checks on the built image |
| `Konflux kflux-prd-rh03 / automation-orchestrator-api-tests-devel-pull-request` | Konflux API tests (when `backend/` changes) |
| `Konflux kflux-prd-rh03 / automation-orchestrator-ui-tests-devel-pull-request` | Konflux UI tests (when `frontend/` and/or `backend/` changes) |

Konflux pipelines use path filters in `.tekton/`. If those paths did not change,
the pipeline will not start and the matching Konflux Gate job skips after its
startup window.

GitHub **CI Frontend** path detection strips `frontend/.cursor*` paths before
deciding whether to run the full stack (synced Cursor rules are not product
code). PRs that only touch `.claude/skills/` already skip that stack because
those paths do not match the `frontend/` filter.

### Fork PRs

Fork pull requests receive the same Konflux coverage as in-org PRs (container
build, Conforma, and Konflux API/UI tests), subject to the same `.tekton/` path
filters. Konflux pipeline secrets are handled **inside** the pipeline.

**GitHub Actions** jobs that read org/repo secrets can still behave differently
on fork PRs.

| Area | Secrets involved | What to expect on forks |
| --- | --- | --- |
| Snyk SAST / SCA | `SNYK_TOKEN` (org) | May skip, fail, or lack token access vs in-org PRs |
| Podman Compose E2E | `RH_REGISTRY_USER` / `RH_REGISTRY_TOKEN` (and related repo secrets such as Currents / OpenRouter where used) | Not fully verified from forks yet — registry login and compose steps are the main suspects if these jobs fail only on fork PRs |
| Maintainer comment commands | N/A | `/build-pr-image` (and similar) only run for org owners/members — see the [backend contributor guide](backend-contributing.md#ci-commands-for-maintainers) |

If you see **other** unexpected failures on a fork PR that look like missing
credentials or secret accessibility (especially outside Konflux), please comment
on the PR so maintainers can confirm and update this section.

**If you opened a fork PR:** keep GitHub Actions checks green. If a Konflux
check fails or you need a maintainer-only command, ask on the PR (for example:
“Could a maintainer please help with this Konflux / Required Checks failure?”).

**How results show up:** Konflux pipelines appear as GitHub Checks on the PR
(names like `Konflux kflux-prd-rh03 / …` and `Red Hat Konflux / …`). The
`(Backend)/(Frontend) Konflux Gate` jobs wait on the **container build +
Conforma** checks and feed into `(Backend)/(Frontend) Required Checks`. Konflux
API/UI test pipelines are separate checks (and may post a summary comment);
they are not what the Konflux Gate waits on.

Visual baseline updates via `/update-screenshots` are documented separately in
[visual regression guide](https://github.com/syntara-orchestration/syntara/blob/devel/frontend/packages/syntara-ui/VISUAL_REGRESSION.md)
(that command refuses fork PRs).


## Reporting Bugs

Report bugs and feature requests via
[GitHub Issues](https://github.com/syntara-orchestration/syntara/issues)
(same as [GOVERNANCE.md](https://github.com/syntara-orchestration/syntara/blob/devel/GOVERNANCE.md)). Security vulnerabilities must follow
[`.github/SECURITY.md`](https://github.com/syntara-orchestration/syntara/blob/devel/.github/SECURITY.md) instead of public issues.

## Contract Generation

When backend API schemas change, regenerate the frontend TypeScript types:

```bash
make gen-contracts
```

This reads OpenAPI specs from `backend/src/syntara/schemas/` and generates types in `frontend/packages/syntara-contracts/src/`. Include the regenerated types in the same PR as the schema changes.

## Documentation Site

The published docs site uses [MkDocs Material](https://squidfunk.github.io/mkdocs-material/) and is built by Read the Docs.

### Dependency management

Direct dependencies are declared with range constraints in `docs/requirements.in`. A compiled lockfile (`docs/requirements.txt`) pins every transitive dependency so builds are reproducible. Dependabot opens weekly PRs for transitive dependency updates (configured in `.github/dependabot.yml`).

When adding or removing an MkDocs plugin, edit `docs/requirements.in` then recompile the lockfile:

```bash
uv pip compile --universal --generate-hashes --output-file docs/requirements.txt docs/requirements.in
```

Include both files in the same PR.

### Local preview

```bash
make docs-serve   # Live-reload server on port 8080
make docs-build   # Validate with mkdocs build --strict (same check CI runs)
```

## Commit Conventions

Use [Conventional Commits](https://www.conventionalcommits.org/) for commit subjects and pull request titles: `<type>(<scope>): <description>`, e.g. `fix(auth): handle expired tokens`.

- Common types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`.
- `scope` is optional. When you leave it out, leave out the parentheses too, e.g. `fix: handle expired tokens`.
- Never use square brackets in the subject (`fix[auth]: …` or `[AAP-12345] fix: …`). Reference the Jira key in the PR description.

## No Jira References in Code or Docs

Jira is internal, so don't put Jira issue keys (e.g. `AAP-12345`) or Jira URLs in code comments, docstrings, `TODO`s, test names, skip reasons, log/error messages, or documentation. Explain the reason in plain language instead. The PR description must still reference the Jira work item the PR addresses, by plain key only and never by URL (see above). Keys are also fine in branch names and commit message bodies/footers.

## Developer Certificate of Origin

All contributions MUST include a `Signed-off-by` line in the commit message, certifying that you wrote or have the right to submit the code under the project's license. Add it automatically with:

```bash
git commit -s
```

By signing off, you agree to the [Developer Certificate of Origin](https://developercertificate.org/).

## Code Review

All changes require review before merging. Backend-only changes need backend reviewer approval; frontend-only changes need frontend reviewer approval. Cross-cutting changes need both.

## Getting Help

Have a question or need guidance? Start a conversation in [GitHub Discussions](https://github.com/orgs/syntara-orchestration/discussions) before opening an issue. For bugs and feature requests, use [GitHub Issues](https://github.com/syntara-orchestration/syntara/issues).
