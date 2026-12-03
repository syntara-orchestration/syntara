# Syntara browser setup

Read this when the PR app is Syntara. Follow the [shared execution
rules](agent-run.md) for check verdicts and evidence. The local app runs through
`syn`; identify the matching instance for the exact app URL before using a
readiness or login helper.

## Readiness and mode

- Before browser execution, map each planned check to the feature dependencies
  and safe fixture it needs. Use the selected source criteria, PR implementation, and the
  selected manager's current help or docs to identify the required mode and
  whether the feature needs the UI, API, worker, or a real target. Do not infer
  that a worker or target is available just because the UI or API is running.
- For optional or conditionally rendered UI, trace the controlling feature flag,
  permission, project or configuration setting, or fixture before the dependent
  checks. Verify it through the authenticated browser at the exact UI origin and
  record it as a named prerequisite. If it is unavailable, mark only dependent
  checks `BLOCKED` or `unknown`.
- Confirm `git remote get-url origin` identifies the repository selected by
  the pull request before using its runtime. A matching branch name in another
  checkout is not sufficient.
- Run `syn status --json` and match `record.worktree` to the real path of the
  selected checkout; also confirm the record's branch, mode, state, and
  required process liveness. Use that record's ports and database name. A
  branch name alone does not identify a `syn` instance because each checkout
  has its own instance.
- If `syn status --json` or a readiness probe fails with
  `Operation not permitted` or another access-layer error, treat it as an
  access blocker, not evidence
  that Podman or the app is down. Retry the same no-write check through a
  permitted execution path. Once it runs, report the actual runtime result
  separately from missing feature services or fixtures.
- If a required service or safe disposable target cannot be verified, mark only
  the dependent checks `BLOCKED`. Do not restart a running instance merely to
  enable QA or send a live feature command to an unverified target. If the user
  explicitly requests a configuration change that requires a restart, restart
  only the branch-owned service, preserve its volumes, and verify other
  worktree instances remain untouched. If the restart scope cannot be isolated,
  stop and ask before interrupting the shared environment.
- For a full-mode app, the final `--check-only` readiness check must pass
  before browser execution. Rerun the same check before reporting as the
  plan-generation skill directs.
- For mock mode, confirm the matching branch's UI and Mock ports are up and
  verify the selected mock fixture. Record that backend behavior was mocked.
  Do not use the backend password handoff in mock mode.
- Reuse a ready matching instance. Start only when a complete manager status
  confirms the exact instance is absent or stopped. `syn start` restarts an
  existing checkout, so never use it until `syn status --json` confirms that
  checkout has no running instance. Apply the explicit, branch-scoped restart
  exception above only when the user requests a prerequisite configuration
  change that needs a restart.
- Use the selected manager's status and runtime evidence to confirm the local
  UI and runtime match the PR head before browser execution. Follow shared
  rules for mismatches and missing feature prerequisites.
- Run the generic browser controller with `QA_PLAYWRIGHT_PROJECT` set to the
  existing `frontend/packages/syntara-ui` installation and the exact local UI
  origin. It uses an installed Chrome or Playwright Chromium, not the normal
  `npm run e2e` servers, which may point at another app.

## Browser-level prerequisite check

After safe login and before running dependent cases, validate shared fixtures
through the authenticated browser at the exact UI origin reported by the
matching manager. Confirm the Integration/resource list contains the selected
fixture and open the branch-local workflow fixture that the plan will use. If scenarios need saving,
confirm that their documented disposable fixture can be saved and reopened.
The database preflight confirms that rows exist; it does not confirm that the
browser API can read them or that project scope permits their use.

Take a browser snapshot after the initial page load and confirm that the
Syntara app shell or expected login form rendered. A live UI process and HTTP
200 from `/` do not prove that the frontend module loaded; if the page is blank
or shows a runtime error, inspect the matching UI log and mark dependent checks
`BLOCKED` until the app renders.

For an empty list or missing workflow, capture the visible result and check the
browser's sanitized request status or the CORS response for the exact UI origin.
Do not inspect response bodies, tokens, cookies, or storage. Compare the actual
UI origin with `APP_CORS_ALLOW_ORIGINS`; do not treat a readiness warning alone
as proof of the failure. Verify a safe Kafka broker and disposable topic before
checks that send or consume records. If a shared prerequisite fails, use the
shared-blocker rule in [the run rules](agent-run.md) and skip only its dependent
checks.

If a requested local configuration change must be applied to a running
instance, identify the exact-worktree `syn` instance and the smallest service
restart needed. Get the user's
approval before interrupting a running instance. Do not restart unrelated
worktree instances or the Podman machine. Preserve data volumes and verify the
branch and services again before browser execution.

## Login

Wait for Syntara's initial silent refresh and auth-provider lookup to finish.
Do not inspect cookies, browser storage, or token values. In mock mode, use only
a documented synthetic mock-auth path. If the visible controller cannot
establish that safely, mark browser checks `BLOCKED`; do not use local account
credentials.

In full mode, a fresh isolated context has no prior session. If the login page
appears, use the one-use local handoff:

1. Confirm the worktree is on the PR head branch and the page URL is the exact
   `http://localhost:<ui-port>` reported for that manager's matching instance.
2. Prepare a one-use script with
   `npm --prefix packages/qa-tools run -s qa-run -- login-handoff --repo <Syntara-worktree> --expected-branch <PR-branch> --origin <exact-UI-origin>`. The command verifies
   the matching `syn` instance's running UI/API and exact origin (`syn` is matched by
   checkout path and branch). It returns JSON containing
   `source_path` and `cleanup_directory`; it never prints the password. The
   file contains the password briefly, has mode `0600` in a private temporary
   directory, and expires after three minutes. This prevents model-facing
   tool-argument and clipboard exposure, not access by other processes running
   as the same OS user. Use it only with trusted local browser control on the
   same machine. Do not open, read, copy, or otherwise inspect the file.
3. Send the controller's `script` command with only `source_path`. The
   controller accepts only its own input overlay or a validated private login
   handoff, pauses live frames, injects the one-use script, and waits for it to
   finish before returning. Never inline the script, password, or file
   contents in a tool call or output. The script checks the exact origin,
   opens **Sign in using local account** when identity providers hide the
   local form, fills the labeled local login fields, and submits **Log in**.
   The reply is `{"paused":true,"script":"login-handoff","handoff":{"status":...}}`.
   The status is one of `authenticated`, `wrong_origin`,
   `login_fields_not_found`, `login_button_not_found`, `login_not_confirmed`,
   or `handoff_failed`; no other value or field is returned. Wait for this
   reply before cleanup or any later command.
4. Immediately run `npm --prefix packages/qa-tools run -s qa-run -- login-handoff --cleanup <cleanup_directory>`,
   even if evaluation fails. Automatic expiry is a fallback. Never inspect the login
   request or response body, credential field values, cookies, browser storage,
   or token values.
5. After a successful result, take a fresh `snapshot`. Verify the login page
   is gone and intended local app content is visible before continuing. If
   login is not confirmed, leave the page open for the user and report the
   sanitized failure. Never fall back to stdout, browser tool arguments, or
   the system clipboard.

`syn` startup does not copy the bootstrap password to the clipboard. Never
print or include a password in
prompts, tool output, screenshots, or reports. After full-mode login, inject
the input overlay as described in [shared execution rules](agent-run.md); do
not inject it before or during the login handoff.
