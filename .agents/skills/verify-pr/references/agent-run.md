# Shared execution rules

Use these rules for every `$verify-pr`. Record structured results while the user watches the shared view.

## Preconditions

- Complete the PR, selected-source, fixture, runtime target/configuration, and local
  readiness steps in `SKILL.md` and the plan-generation skill.
- Use the [generic browser session](browser-session.md) so every app action
  appears in `/watch`. Do not install browser tooling for this run. Another
  controller is acceptable only if it sends the same live frames and writes
  the shared plan's fields and evidence.
- Target only the local app for the PR's exact branch and head revision.
  Confirm the URL, branch, and runtime revision from local evidence. Do not use
  production, staging, another branch, or an unrelated browser tab.
- Keep each run isolated from existing browser state. The generic controller
  launches a fresh process and context; use it for every page in the run.
- If the app or PR head cannot be confirmed, mark browser-dependent checks
  `BLOCKED`. If a feature prerequisite is missing, mark only the checks that
  depend on it `BLOCKED` and record the specific reason.
- Confirm `GET /run` shows the intended run and exact head, then give the user the `/watch` URL.

## Shared prerequisite gate

Before individual checks, group them by their shared fixtures and services. For
each group, run one safe preflight through the same authenticated browser,
origin, and app mode used for the checks. Verify that the browser can load the
required fixture or resource list, open any required workflow, and reach the
save/reload path when persistence is part of the scenario. Verify a worker,
broker, or real target only for checks that depend on it. A seeded database row
or a passing generic health endpoint is not proof that the browser can use the
fixture.

For each optional or conditionally rendered control, verify the gate traced by
the plan first: feature flag, permission, project or configuration setting,
runtime mode, or fixture. Use the plan's browser-visible probe. If the gate is
unavailable, mark only the dependent checks `BLOCKED` or `unknown`; do not
record `FAIL` and do not claim the control is broken. Enable gates only through
documented, branch-local setup; do not toggle shared or production flags or
permissions for a QA run.

When a gate fails, record the exact observed failure and the checks that depend
on it. Mark those checks `BLOCKED` without repeating the same failed setup in
each scenario. Continue unrelated checks. Treat warnings as leads to verify,
not as proof of a cause. Do not call a feature broken solely because a
prerequisite is missing, and do not call it ready until the browser path works.

## Start the visible browser

Start the shared-view server with the validated plan and exact local app URL.
Give the user the `/watch` URL before the first check. The live view is for the
human; do not require a separate CUA, desktop, or visible-browser integration
to open it.

Follow the [generic browser session](browser-session.md) to start the isolated
controller and inspect or act on the app. If the controller cannot launch,
report the concrete error and mark browser-dependent checks `BLOCKED`; do not
run an invisible driver as a substitute.

A failure in a separate visible-browser service does not block the run. If it
reports that its browser access host is unavailable, or cannot reach
`127.0.0.1` on this machine, report that as an integration limitation and
continue with the isolated controller. The user can open `/watch` in their own
local browser, and the controller continues to publish frames there.

## Show agent input in the app

Before the first check, send `script` with the path to
the generated `scripts/agent-input-overlay.js`, then `resume`. For Syntara, follow the
[Syntara browser guide](syntara-browser.md) and inject the overlay only after
the login handoff succeeds. The controller checks that the overlay exists
before capturing evidence and restores it after full-page navigation.

The overlay marks pointer clicks with an animated ripple and viewport
coordinates. It renders each navigation key, such as Enter, Space, Tab,
Shift+Tab, Escape, and arrow keys, in a native `<kbd>` keycap. Its brief motion
respects `prefers-reduced-motion`. It does not collect typed characters or
read form values. It is hidden from the accessibility tree and does not
intercept pointer or keyboard input. Keep it active while running checks so
the live view and any failure clip show what input caused the observed UI
change. Inject it only into the app page, not the test-plan page. Closing the
browser removes it after the run.

## Transfer files through the isolated browser

For an app-mediated export/import check, use the generic controller's `download` and `upload` commands in the same browser session. Click the visible Export control with `download`, then use the returned opaque `fileId` with the visible Import control. The controller stores downloads in a private temporary directory, accepts uploads only by same-session `fileId`, enforces file-count and size limits, and removes the directory when it closes. Never pass arbitrary host paths, credentials, cookies, or unrelated user files. A downloaded file is only a fixture; inspect the app after import and require visible confirmation before marking the check. If a check needs a local fixture that the app cannot export and no approved fixture workflow can provide, record the check as `NEEDS HUMAN` or `BLOCKED` with the reason.

Use `click.waitForResponse` when a check needs to prove that a save or test request completed. Match an exact `/api/` path and method; the controller returns only HTTP method, status and success, never response content. Use `waitFor` after other asynchronous actions before judging their result. Use `inspectValue` for exact comparisons of non-secret text in a visible editable input or textarea; it returns only length and equality. The controller bounds `resize` and `wheel` actions and keeps them on the app origin.

## Run viewport and mobile checks

Run each planned user-facing UI check only for the viewport legs selected in
its structured plan. A legacy structured plan without `legs` requires both
Desktop (1280×800) and Phone (390×844). The `/watch` toolbar is there so the
user can observe the active size; the agent applies each selected size through
the controller:

```json
{"op":"resize","width":1280,"height":800}
{"op":"resize","width":390,"height":844}
```

Before each selected viewport leg, resize to its declared dimensions and
confirm the controller reports that size. Run its planned actions from the
stated starting page and state. Repeat from the same starting state for every
other selected leg. The generic controller's
`resize` command changes only the CSS viewport; it is a narrow-width browser
check, not mobile-device emulation. Use it for requirements about CSS width or
breakpoint behavior, and describe the environment as a CSS-width resize.

When a criterion claims phone or mobile behavior, enable real device emulation
on the same visible browser page before navigating to the route and opening
the UI under test. Verify that mobile and touch emulation are active. Do not
open a dialog on desktop and then resize the open dialog to produce phone
evidence. If the available visible controller cannot enable mobile emulation,
you may record what the narrow CSS viewport showed, but leave the
mobile-specific verdict `NEEDS HUMAN`; do not infer mobile pass or failure from
that screenshot. See [the browser-session guide](browser-session.md) for the
controller's emulation limits and setup.

Use a safe, verified fixture for each selected leg; do not repeat non-idempotent
writes, destructive actions, or external side effects. If a leg cannot be
repeated safely, report it as `BLOCKED` or `NEEDS HUMAN` and preserve the other
selected legs' outcomes in its observation. If one viewport fails, still run
the other selected leg when its actions remain safe so the report retains all
selected results.

Keep the selected viewport results in the same planned check unless the plan
has a separate check for a distinct mobile acceptance criterion. A combined
check passes only when every selected leg passes. Name Desktop or Phone in
every non-pass observation and attach screenshots that show the actual test
environment. Restore the default desktop viewport before starting the next
check. A viewport width explicitly outside the selected requirements is a
scope note, not a blocker or coverage gap.

## Verify nested scrolling and dialogs

An initially clipped modal or code pane is not proof that its content is
unreachable. Identify the dialog and inspect its visible descendants to find
the element that actually scrolls. Use read-only DOM or computed-style
inspection to compare `overflow`, `clientHeight` with `scrollHeight`, and
`clientWidth` with `scrollWidth`; do not guess that the dialog shell or page
body owns the scroll.

Send the user's input over the identified scroll area: use a wheel gesture for
desktop, or a touch swipe inside that area when testing mobile emulation. Check
vertical and horizontal movement separately. Confirm that the scroll position
changes and that the expected final content and controls, such as the last JSON
line and Close button, become visible. Use keyboard scrolling only with focus
on the intended scroll area. Do not use script-driven scrolling or CSS changes
to force the expected result.

Record `FAIL` only when the supported user input is sent to the correct scroll
area in the verified target viewport and the required content or control still
cannot be reached. If the scroll target is unclear, the controller cannot send
the relevant touch input, or the viewport was only CSS-resized for a
mobile-specific requirement, use `NEEDS HUMAN`. Capture evidence from the same
viewport and emulation state used for the verdict, including the scrolled
state; do not present a desktop-resized modal as a real-phone failure.

## Execute and record checks

Run checks sequentially in one browser session because they may share page or
application state; do not split checks among multiple execution agents. Use a
live accessibility snapshot or DOM to identify controls and verify text,
state, and focus. For rich code editors that cannot be reached with `fill`, use the controller's
`type` command on the visible editor surface. It inserts text through the browser keyboard API and does not echo the text in its result. Use screenshots when a check is
specifically visual. Do not guess selectors or infer success from an action
having been issued.

For each plan item, use one of these results:

- `PASS` — the stated outcome is directly visible and matches the
  expectation.
- `FAIL` — the UI shows a direct, observable mismatch.
- `BLOCKED` — a required app, account, page, safe fixture, or browser
  controller is unavailable.
- `NEEDS HUMAN` — the result is subjective, ambiguous, or cannot be reliably
  assessed with the connected browser, or needs a human decision or
  authorization.

Record one result per required leg with a concrete observation. The server derives the check verdict and rejects missing legs, unresolved reviews, or unaudited coverage. Use `BLOCKED` when a prerequisite
prevents execution and `NEEDS HUMAN` when judgment or authorization is needed;
do not leave a check blank with only an unrun reason.

Before classifying a visible mismatch as `FAIL`, check the relevant PR
discussion context gathered in [the plan skill](../../create-pr-test-plan/SKILL.md). An explicit author
clarification can explain why behavior requested in an earlier comment or
derived from an ambiguous criterion is intentionally absent. If the running
app matches that clarified behavior, do not count the omission as a product
failure. If the author comment conflicts with formal criteria from a selected
source or the PR and
does not clearly resolve that conflict, mark the affected check `NEEDS HUMAN`
and include the relevant comment permalink and its status in the Markdown
report. Do not treat an unanswered reviewer request as an author decision.

Before recording a FAIL, verify library-component interactions against the
version used by the app and its relevant documentation or source. For tabs,
separate active selection, keyboard focus, and overflow scrolling; do not
assume Left or Right Arrow selects a tab. For narrow viewports, scroll the
intended inner containers and verify that content remains reachable. Clipping
before scrolling does not by itself establish a failure. If documented
component behavior or nested scrolling conflicts with the plan expectation,
correct the check and rerun it, or use NEEDS HUMAN until the expectation is
resolved.

Only exercise checks against disposable, branch-local data prepared through
the documented fixture workflow. Do not delete existing data, send messages,
trigger external integrations, publish, purchase, or perform other
irreversible actions. If a check requires those actions, mark it `NEEDS
HUMAN` or `BLOCKED`. Do not create records through the UI as a substitute
for the fixture workflow.

Execute only checks with a clear visible outcome and safe preconditions.
Visual or accessibility judgment that cannot be established from browser
evidence remains `NEEDS HUMAN`. Submit each result with the browser controller’s structured `mark` operation. The shared plan reflects the derived verdict and observations.

## Capture failure videos in the plan

For a keyboard or pointer failure, send `videoStart` before a safe repeat of
the action and `videoStop` with the stable check ID and an `.mp4` name after the
mismatch is visible. The controller encodes frames with the already installed
`ffmpeg` and attaches the clip to that check. Keep the input overlay active so
the clip shows the key or click. Send `capture` for a useful still image. Check
the attachment count and preview in the shared form before moving on. Capture
only the local app and disposable fixture after login. Never record
credentials, cookies, tokens, login handoffs, or unrelated user data. If a
safe clip is unavailable, retain `FAIL` and explain why in the check comment.

## Finish the local run

Confirm every planned leg has a result and each blocked or needs-human leg has been reviewed. Audit requirement coverage. Compare the result counts with the visible
plan. Verify that comments and attachments survive a reload of the shared view
before exporting. Export the completed plan and evidence for publication; if
this view cannot export its state, keep the result local and report that the
publish step is blocked.
Never publish the original unfilled HTML as the completed plan.
