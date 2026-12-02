# Contributor QA tooling refactor plan

This plan moves maintainable Node tooling to strict TypeScript while keeping
Python only at boundaries that need Syntara's Python runtime. Existing command
behavior, local data, and run formats remain compatible throughout the work.

## Naming

The supported command, product, package, and persisted identifiers all use the
`syn` name. The CLI reports itself as `syn`, runs from `packages/syn` through
`make syn`, and the package is `packages/syn` / `@syntara/syn`. The state directory, environment
variables, ownership labels, instance identifiers, and resource names also use
`syn`.

There is no legacy compatibility layer. This tooling has not been integrated
with existing user state, so the rename is a clean break rather than a
migration. Tests assert the full set of names so a stray legacy spelling fails
the package checks.

## Target structure

Use the existing TypeScript utility package shape: a package manifest, `src/`,
`test/`, strict compiler settings, lint, typecheck, and test commands.

```text
packages/
  skill-tools/
    src/
      qa-plan/
      qa-run/
      browser/
    test/
  syn/
    src/
    test/
.agents/skills/
  my-qa-pr-run/       # skill instructions, references, templates, fixtures
  my-qa-test-plan/    # skill instructions, references, templates, fixtures
bin/
  qa-plan            # thin launcher
  qa-run             # thin launcher for local QA execution
```

Move the QA runtime currently under
`.agents/skills/my-qa-pr-run/scripts/` into `packages/skill-tools/src/`:
the browser session, live plan server, run store, exporter, file transfer, and
viewport helpers. Expose them through package entrypoints instead of importing
TypeScript through a deep `tsx` path. Run Syn with `make syn ARGS="..."`. Keep
`bin/qa-plan` as a stable user command and add `bin/qa-run` for the execution
tools.

Keep `.agents/skills/` focused on instructions and reviewable assets. Author
the input overlay in TypeScript and generate the standalone JavaScript file
that the browser needs. Remove runtime `.mjs` modules from the skill directory
after all callers use the package entrypoints.

## Python boundaries

Keep these Python operations explicit and narrow because they inspect or run
the Syntara backend's Python application:

- `compat-probe.py` imports the selected checkout's Pydantic settings model
  inside that checkout's `uv` environment.
- `seed_syntara_qa.py` runs Syntara's registered seeders and verifies their
  database effects through SQLAlchemy.
- `run_syntara_qa_fixture.py` invokes the backend's shared fixture seeders.

Give each bridge a versioned JSON input/output contract, bounded execution,
and Python regression tests. Keep database selection, read-only verification,
and fixture checks in place. Move general orchestration into TypeScript.
Replace `prepare_browser_login.py` with a typed helper that verifies
`syn status --json`, reads the password without printing it, creates the same
private short-lived handoff file, and cleans it up on success or failure.

## Strict TypeScript rules

- Share the common strict compiler options across the tool packages, including
  `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, and
  `useUnknownInCatchVariables`. Keep Node module settings package-specific.
- Use type-aware ESLint rules for unsafe values, floating promises, unchecked
  unions, and non-exhaustive command handling. Keep boundary rules that stop
  CLI, workflow, adapter, and contract modules from depending on the wrong
  layer.
- Validate JSON from stdin, files, subprocesses, and local HTTP requests with
  Zod schemas before using it. Model browser commands and their replies as
  discriminated unions. Avoid `any` in source and tests.
- Treat `.mjs` as configuration or generated output, `.js` as the generated
  browser overlay only, and `.py` as the three documented backend bridges.
  Add a CI check that flags new runtime scripts outside those exceptions.
- Standardize TypeScript unit tests on the repo's existing Vitest pattern.
  Keep Python bridge tests in Python. Keep CLI tests isolated with temporary
  state and fake Podman, Git, and service executables.

## Migration sequence

### 1. Freeze compatibility contracts and fix browser boundaries

Add regression coverage for the current CLI arguments and exit codes, Syn
state schemas and paths, QA plan and event versions, run resume, exported ZIP
contents, and the browser JSON-line protocol.

Before moving the browser code, fix the review findings:

- Check the page origin before every browser action and stop accepting actions
  after the page leaves the configured app origin.
- Permit only the bundled input overlay and a validated private login handoff
  file for script injection.
- Wait for the login handoff's completion signal and return only its sanitized
  status before cleanup or the next browser command can run.

### 2. Move the QA runtime into the TypeScript package

Move one module group at a time: run persistence and schemas, export, file
transfer, live server, then the browser controller. Keep the current on-disk
event journal and export formats unchanged. Use the same command names and
one-line JSON request/response format while moving callers to `bin/qa-run`.

Convert the current `.mjs` tests to TypeScript and add focused tests for
origin changes, approved script sources, asynchronous login completion,
temporary file cleanup, run resume, and export integrity.

### 3. Rename and align the Syn package

Use `packages/syn` and `@syntara/syn` throughout. Update launchers, package
scripts, tests, and contributor documentation in the same change. Use
`SYN_STATE_DIR`, `SYN_PODMAN_MACHINE`, the `syn` state directory, and
`syn`-prefixed ownership labels and resource names. There is no legacy-state
migration because the tooling has not been integrated. Add tests that assert
no legacy identifier remains and that representative records use the `syn`
names.

Keep the Python compatibility probe behind a typed adapter. Do not rewrite its
Python model inspection as a second implementation of Pydantic behavior.

### 4. Integrate normal repository checks

Add the packages to root `make install`, `make lint`, `make typecheck`,
`make test`, and `make format` targets. Ensure CI runs the same package checks
and the language-boundary check. Document the one supported installation and
execution path; remove commands that run internal `.mjs` files directly.

### 5. Remove migrated sources and qualify the runtime

After all callers use TypeScript entrypoints, remove duplicate `.mjs` and
`.js` implementations and update the skill references. Keep a separate real
Podman qualification for Syn's start, readiness, stop, and state compatibility;
fixture tests alone do not establish real-engine readiness.

## Acceptance gates

- `syn` help, arguments, exit codes, JSON status, and user-facing messages stay
  stable across the refactor.
- State paths, environment variables, identifiers, ownership labels, and
  resource names all use `syn`; no legacy identifier remains in code, tests,
  docs, or generated output.
- QA plans, journals, resumable runs, coverage decisions, publication receipts,
  attachments, and ZIP exports keep their current schema and meaning.
- Browser commands remain on the verified local app origin, script injection
  is limited to the approved overlay or login handoff, and login success or
  failure is observable without exposing credentials.
- Root checks cover every TypeScript package and fail on new unapproved
  JavaScript or Python runtime scripts.
- Each migration slice passes its package checks after `make install`; real
  Podman qualification is recorded separately from mocked tests.
