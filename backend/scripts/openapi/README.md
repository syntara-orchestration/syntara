# OpenAPI Validation Scripts

This directory contains standalone scripts for validating OpenAPI spec changes. These scripts are used by GitHub Actions workflows but can also be run locally for development and debugging.

## Scripts Overview

### Core Scripts

#### `install-oasdiff.sh`
Installs the `oasdiff` tool with checksum verification to prevent supply chain attacks.

```bash
# Install to /usr/local/bin (default)
./install-oasdiff.sh

# Install to custom directory
./install-oasdiff.sh ~/bin
```

**Environment Variables:**
- `OASDIFF_VERSION` - Version to install (default: 1.18.5)
- `EXPECTED_CHECKSUM` - Expected SHA256 checksum (pinned for version)

#### `check-breaking-changes.py`
Checks for breaking changes in OpenAPI spec using `oasdiff`. Automatically resolves the spec path relative to the git root, so it works from any subdirectory (e.g., `backend/` in the monorepo).

The gate enforces these rules:
1. **Every meaningful spec change must update `info.version`.** Comparison is canonical (semantic), so serialization-only diffs (whitespace, key order, quote style) do not require a version change. A meaningful change that leaves `info.version` unchanged is blocked (`version_bump_required`).
2. **The version increment must match the change type**: increment the `minor` version for additive changes (new endpoint, field, or enum value), the `patch` version for spec-only edits (description, example, annotation). An incorrect version increment is blocked (`incorrect_version_increment`).
3. **Breaking changes are blocked in place** — full stop (`breaking_blocked`). The only override is the privileged `breaking-change-approved` label. The shared approval-label authorization workflow restricts changes to active members of `ansible/ansible-staff-eng-leads`. A new major version is a new spec at a new path and does not register as a breaking change here. An approved breaking change must still increment `info.version` by a `minor` version.

```bash
# Compare current branch against devel
./check-breaking-changes.py --base devel --head HEAD

# Compare specific spec files
./check-breaking-changes.py --base-spec old.yaml --head-spec new.yaml

# Include PR labels (JSON-encoded array) for the breaking-change approval override
./check-breaking-changes.py --base devel --head HEAD \
  --pr-labels '["breaking-change-approved", "bug"]'

# Output as text instead of JSON
./check-breaking-changes.py --base devel --head HEAD --format text
```

**Exit Codes:**
- `0` - Allowed: no meaningful change, non-breaking change with the correct version increment, or approved breaking change with a minor increment
- `1` - Blocked: breaking change without approval, a meaningful change with no version change, or an incorrect version increment
- `2` - Error running oasdiff or processing specs

When the gate blocks and `--format json` is used, a human-readable summary (spec path, versions, `version_bumped`, breaking changes) is also written to stderr so CI logs stay actionable.

**Output (JSON):**
```json
{
  "has_breaking_changes": bool,
  "breaking_changes": "oasdiff output...",
  "all_changes": "full changelog...",
  "has_changes": bool,
  "version_bumped": bool,
  "base_version": "1.0.0",
  "head_version": "1.0.0",
  "version_bump_type": "major" | "minor" | "patch" | null,
  "expected_bump_type": "minor" | "patch" | null,
  "breaking_approved": bool,
  "spec_path": "backend/src/syntara/schemas/openapi.yaml",
  "gate_code": "ok" | "breaking_approved" | "breaking_blocked" | "version_bump_required" | "incorrect_version_increment"
}
```

### GitHub Integration Scripts

#### `post-breaking-changes-comment.py`
Posts or updates GitHub PR comment with breaking changes check results.

```bash
# Post results to PR
./post-breaking-changes-comment.py \
  --results results.json \
  --pr-number 123

# Specify repository explicitly
./post-breaking-changes-comment.py \
  --results results.json \
  --pr-number 123 \
  --repo syntara-orchestration/syntara
```

**Requirements:**
- `gh` CLI must be installed and authenticated
- Results file from `check-breaking-changes.py`

## Local Development Workflow

### 1. Install Dependencies

```bash
# Install oasdiff
./scripts/openapi/install-oasdiff.sh

# Verify installation
oasdiff --version
```

### 2. Check for Breaking Changes

```bash
# Using make (recommended)
make check-openapi-breaking

# Or directly
./scripts/openapi/check-breaking-changes.py \
  --base devel \
  --head HEAD \
  --format text
```

### 3. Check Contract Freshness

Contract freshness is enforced by the `Check Contract Drift` CI workflow, which regenerates
the contracts and fails if the committed types are stale. To check locally:

```bash
# Regenerate contracts and inspect the working tree for changes
make gen-contracts && git status --short frontend/packages/syntara-contracts/src/
```

If regeneration produces no diff, the spec change has no type impact and the CI check
passes — no PR-body exception is needed.

### 4. Test Full Workflow Locally

```bash
# 1. Check for breaking changes (blocks on breaking changes or a missing version update)
./scripts/openapi/check-breaking-changes.py \
  --base devel \
  --head HEAD \
  --output /tmp/breaking-results.json

# 2. If a breaking change is unavoidable (requires the privileged label in CI):
./scripts/openapi/check-breaking-changes.py \
  --base devel \
  --head HEAD \
  --pr-labels '["breaking-change-approved"]' \
  --output /tmp/breaking-results.json

# 3. View results
cat /tmp/breaking-results.json | jq
```

## Makefile Targets

### `make check-openapi-breaking-pre-commit`
Pre-commit hook target: skips when `openapi.yaml` is unchanged vs `devel`, otherwise runs `check-openapi-breaking`.

### `make check-openapi-breaking`
Checks OpenAPI spec for breaking changes against the devel branch. Auto-installs `oasdiff` if not present.

```bash
make check-openapi-breaking
```

### `make check-openapi`
Runs all OpenAPI checks (breaking changes).

```bash
make check-openapi
```

## Integration with CI

Breaking-change detection runs through the shared `ansible/actions` oasdiff workflows:

- **`OpenAPI Breaking Changes`** (`.github/workflows/openapi-breaking-changes.yml`) calls the shared
  `oasdiff-detect-breaking-changes.yml` workflow when `backend/src/syntara/schemas/openapi.yaml`
  changes, and fails the PR on unresolved breaking changes
- **`OpenAPI Breaking Changes Comment`** (`.github/workflows/openapi-breaking-changes-comment.yml`)
  posts the breaking-change analysis as a PR comment through the **local** renderer in
  `.github/scripts/src/post-oasdiff-breaking-changes.ts` (built on
  `.github/scripts/src/lib/oasdiff-comment.ts`). The local renderer is authoritative rather
  than the shared `oasdiff-post-breaking-change-comment.yml` workflow because it escapes all
  spec-derived text before posting with `pull-requests: write`, closing the Markdown and HTML
  injection the shared commenter leaves open.
- The CI `pre-commit` job enforces the `check-openapi-breaking-pre-commit` hook and passes
  `OPENAPI_PR_LABELS` so the `breaking-change-approved` override can succeed on the required
  backend check
- Contract freshness is enforced by the **`Check Contract Drift`** workflow
  (`.github/workflows/check-contract-drift.yml`), which regenerates the contracts and fails
  the PR if the committed types are stale

The `.github/workflows/approval-label-authorization.yml` caller runs the shared authorization workflow on pull request and approval-label events. It verifies active membership in `ansible/ansible-staff-eng-leads`; unauthorized changes are reverted when possible, and the check reports the outcome.

## Security Features

All scripts include:
- **Markdown/HTML escaping** to prevent injection attacks in comments
- **Checksum verification** for downloaded binaries (oasdiff)
- **Input validation** for PR body content and justifications

## Troubleshooting

### `oasdiff` not found
```bash
# Install it
./scripts/openapi/install-oasdiff.sh

# Or use make which auto-installs
make check-openapi-breaking
```

### Checksum verification failed
The pinned checksum doesn't match the downloaded file. This could indicate:
- Supply chain attack (binary was modified)
- Wrong version specified
- Network corruption

**DO NOT** bypass the check. Instead:
1. Verify you're using the correct version
2. Check the official checksums at https://github.com/oasdiff/oasdiff/releases
3. Update `EXPECTED_CHECKSUM` in the script if upgrading versions

### `gh` CLI not authenticated
```bash
# Login to GitHub CLI
gh auth login

# Verify
gh auth status
```

## Adding New Checks

To add a new OpenAPI validation:

1. Create a new script in this directory (e.g., `check-something.py`)
2. Follow the existing pattern:
   - Accept CLI arguments for input
   - Output JSON with structured results
   - Include `--format text` option for human-readable output
   - Exit with appropriate codes
3. Add a posting script if it needs PR comments
4. Wire into pre-commit and/or the CI `openapi-breaking-changes` job as appropriate
5. Add a Makefile target for local execution
6. Document in this README

## References

- [oasdiff documentation](https://github.com/oasdiff/oasdiff)
- [Breaking Changes Detection](../../docs/standards/openapi-spec-management.md#breaking-change-policy)
