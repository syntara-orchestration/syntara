# Generic local browser session

Start this controller after the shared-view server is ready. It requires an
existing local project with `@playwright/test` and an installed Chrome or
Playwright Chromium; it does not install either. The browser launches in a
fresh isolated process. Keep its terminal session open while testing.

```sh
QA_PLAYWRIGHT_PROJECT=<frontend-project-with-playwright> npm --prefix packages/qa-tools run -s qa-run -- browser http://127.0.0.1:<shared-port> http://localhost:<app-port>/
```

Give the user the shared server's `/watch` URL before starting checks. Open it
in the user's local browser; do not route it through a containerized, remote,
or CUA browser service, where `127.0.0.1` refers to that service's host. If a
configured visible-browser integration reports that its browser access host is
unavailable, record that as an integration limitation and continue. The
isolated controller is unaffected and keeps publishing frames to `/watch`.

The controller continuously sends JPEG frames to that view. The `/watch`
toolbar offers Desktop (1280×800) and Phone (390×844). Selecting a preset
changes the isolated page's CSS viewport and the toolbar reports the applied
dimensions.
For each planned check, apply only the viewport sizes selected by its
structured plan with `resize`; do not wait for the user to click the toolbar.
The toolbar does not enable touch input or mobile browser emulation.

A 390×844 resize is a narrow CSS viewport in a desktop browser, not a mobile
device. It does not enable mobile viewport behavior or touch input. Do not use
a CSS-only screenshot to claim that a modal or responsive flow works or fails
on a real phone.

For a mobile or responsive requirement, enable device emulation on the same
isolated, user-visible browser page before navigating to the route and opening
the modal. In Chrome DevTools, a viewport such as
`390x844x3,mobile,touch` enables the mobile and touch modes; use a mobile user
agent when the app branches on it. If emulation is applied after the page or
modal loads, reload and reopen it. Confirm the active page and emulation
settings before capturing evidence. If the active visible controller cannot
emulate a mobile device, mark the mobile-specific leg `NEEDS HUMAN` and state
that only a CSS-width resize was available. Keep a CSS-only observation only
when it answers a distinct narrow-width requirement, and label it as such.

Send one JSON command per stdin line and read its one-line JSON response before
the next command. `id` is optional but helps match replies. Examples:

```json
{"id":1,"op":"goto","url":"/settings"}
{"id":2,"op":"snapshot"}
{"id":3,"op":"fillRepeat","selector":"textarea","text":"x","count":16385}
{"id":4,"op":"click","role":"button","name":"Save"}
{"id":5,"op":"hover","selector":"[role=\"group\"][aria-roledescription=\"node\"]"}
{"id":6,"op":"press","key":"Tab"}
{"id":7,"op":"mark","checkKey":"0-0","verdict":"fail","notes":"Save did not respond after Enter."}
{"id":8,"op":"capture","checkKey":"0-0","name":"save-failure.png"}
{"id":9,"op":"click","role":"button","name":"Workflow actions"}
{"id":10,"op":"download","role":"menuitem","name":"Export workflow"}
{"id":11,"op":"upload","role":"menuitem","name":"Import workflow","fileId":"<fileId returned by download>"}
{"id":12,"op":"inspectValue","selector":"textarea","expectedText":"  true \n"}
{"id":13,"op":"waitFor","role":"alert","name":"filter_invalid_syntax","state":"visible","timeoutMs":5000}
{"id":14,"op":"resize","width":390,"height":844}
{"id":15,"op":"wheel","selector":"[role=\"dialog\"]","deltaY":400}
{"id":16,"op":"click","role":"button","name":"Save workflow","waitForResponse":{"method":"POST","path":"/api/v1/workflows","timeoutMs":10000}}
```

`mark` writes the existing shared plan fields and reads them back. `capture`
attaches a screenshot to that check. For an interaction failure, send
`videoStart` before the action and `videoStop` with `checkKey` and an `.mp4`
name after the failure is visible; the controller turns its recent live frames
into a short clip with the already installed `ffmpeg`. It requires the input
overlay to be present before recording or attaching evidence. It restores the
overlay after a full-page navigation.

For a Syntara login, follow the [Syntara browser guide](syntara-browser.md),
which owns the path-only handoff and paused-frame `script`/`resume` sequence.
Follow the [shared execution rules](agent-run.md) for the input overlay and
evidence. Never pass handoff contents, passwords, cookies, or tokens through
controller commands. Use `close` to stop the frame loop and browser when the
run is finished.

For a save that must be tied to an API result, add `waitForResponse` to the `click` command with an exact app API path, method and bounded timeout. The controller returns only the method, HTTP status and success flag; it never returns response headers or body. A timeout means no matching response was observed. Use `waitFor` for visible or hidden UI state after other asynchronous actions. Use `download` to click a visible local-app control that starts a browser download; it saves the file in a private controller-session directory and returns an opaque `fileId`. Use `upload` on a visible control that opens the native file chooser, passing only a `fileId` returned earlier by the same controller session. The controller accepts no host file paths: it can upload only files downloaded by that isolated session. Downloads are limited to 8 files, 10 MiB each, and 20 MiB total, and the private directory is removed when the controller closes. After upload, inspect the visible app state; file selection alone does not prove import succeeded. Use `inspectValue` only on a visible editable input or textarea to compare exact text; it returns the character count and match result without returning the field contents. Do not use it on credentials or secrets. Use `resize` for viewports from 320×240 through 1920×1200. Use `wheel` to move the pointer over a visible target and send a bounded scroll to the content under it. Inspect the resulting screenshot or page state. Use `hover` to reveal controls that appear when a visible node or row is hovered. Use `fillRepeat` to create bounded long inputs for boundary checks without sending the full string in the command; the repeated token is limited to 256 characters and the result to 65,536 characters. It fills the same visible editable control as `fill` and returns only the character count and URL. Use `type` for visible keyboard-editable controls such as rich code editors when `fill` cannot reach them. It clicks the supplied target, inserts text through the browser keyboard API, and reports only the character count. Pass `replace: true` to select all first. Rich editors may add paired characters automatically; inspect the visible result and correct it with keyboard input. Keep the editor visible in `/watch`; do not use script injection to change application values.

The controller acts on one app origin. It checks the page origin before every
action; if the page leaves the configured local origin it stops accepting
commands except `close`. The `script` command accepts only the bundled input
overlay and a validated private login handoff. The controller does not decide
pass or fail: use the plan and live page state to make each judgment, and keep
ambiguous outcomes as `NEEDS HUMAN`. If the controller or live stream fails,
stop and report the affected checks as blocked instead of claiming a complete
visible run.


## Structured check results

For a full QA run, use the stable ID from the plan. The controller reads the
current viewport dimensions when it records a UI result:

```json
{"op":"capture","checkId":"save-workflow","name":"desktop-saved.png"}
{"op":"mark","checkId":"save-workflow","leg":"desktop","verdict":"pass","observation":"The saved name remained visible after reload.","evidenceIds":[]}
```

Include the capture's returned `id` in `evidenceIds` when using it to support
the result. Use `phone` for the phone leg and `backend` for backend checks.
Use `notRun: true` only for an unrun `blocked` or `needs-human` leg. Legacy
prototype sessions continue to use positional `checkKey` values and the
plan form. See [the run record](run-record.md) for local event and resume details.
