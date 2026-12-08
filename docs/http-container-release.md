# HTTP Execution Plane Action

`RELATED_IMAGE_HTTP_REQUEST` opts the HTTP Action into built-in Action seeding.
Set it to the workload image reference supplied by the operator. Without this
input, the HTTP Action is not registered. Python and Bash keep their existing
image override and fallback behavior.

The packaged Action, bearer CredentialRecipe and its Execution Plane registry
IntegrationType must match the HTTP step container. That registry
IntegrationType groups credential recipes for an Action; it does not create a
Syntara integration instance. Registry records are seeded together. Reseeding
updates the configured image reference and manifests while preserving registry
IDs.

Release integration requires the operator to forward the HTTP image from its
bundle into the backend migration job. Supply the approved image reference;
this change does not supply a placeholder digest or mutable tag.

## Dispatch and credentials

An HTTP node with an `execution_profile` selecting an `execution_target` runs
through the registered HTTP Action. Nodes without a profile keep the native
HTTP executor, even when the Action is installed. The workflow records a
Temporal patch before adding the execution ID to the HTTP activity, and tracks
only opted-in HTTP activities for EP cancellation.

The EP Action accepts public HTTP requests and the registered
`syntara.http.bearer` credential recipe. A workflow node can bind a project
credential directly:

```json
{
  "method": "GET",
  "url": "https://api.example.com/status",
  "credential_bindings": [
    {
      "credential_recipe_id": "syntara.http.bearer",
      "credential_ref": "<project credential UUID>"
    }
  ],
  "execution_profile": {
    "type": "execution_target",
    "execution_target_id": "<target UUID>"
  }
}
```

The shared credential callback checks that the recipe and credential are bound
to this workflow node, that the credential belongs to the execution project,
and that it remains enabled. It decrypts the credential only after those
checks and returns the token document expected by the HTTP Action. The HTTP
credential is not pinned to a URL origin, so a bound bearer token can be sent
to any destination configured by that workflow node. Native HTTP remains the
default and retains its existing bearer, basic-auth, API-key and Secret URL
credential behavior. The EP Action currently supports the bearer recipe.

The EP dispatch copies only declared HTTP Action inputs. Header-based
authentication and credentials embedded in the URL are rejected; use a stored
credential binding instead. Header and query parameter values must be strings.
AO validates the full Action result before applying the workflow output
mapping. An empty `outputs: {}` suppresses executor fields; expressions use the
same `result` namespace as native HTTP. The container applies public-destination
validation, including redirect checks, and response limits. Missing Action
seeds and failed submissions produce errors rather than falling back to native
HTTP.

## Live acceptance suite

The suite is `backend/tests/e2e/execution_plane/test_http_workflow.py`. It
creates temporary workflows and deletes them after each test, cancelling any
unfinished executions first. Successful EP requests need a claimed and
completed work item on the selected target; native requests must not create EP
work. Other cases cover upstream errors, request timeouts, cancellation, output
mapping, retries and loop correlation.

Before running, deploy the HTTP runtime branch and approved seeded image into a
test AO/EP installation. Provide `APP_BASE_URL`, `APP_ADMIN_PASSWORD_PATH` (or
`ADMIN_PASSWORD`), `EP_API_URL`, `EP_API_CA_FILE`, and `EP_SERVICE_TOKEN` or
`EP_AO_JWT_PRIVATE_KEY_FILE`. The JWT material must match the test deployment.
Do not print credentials into logs or put them in workflow parameters.

HTTP-specific inputs:

- `E2E_HTTP_TARGET_ID`: UUID of a ready EP target in the test deployment.
- `E2E_HTTP_BASE_URL`: operator-owned public HTTPS httpbin-compatible fixture
  supporting `/get`, `/status/503`, `/delay/10` and `/delay/30`. The fixture
  must echo the `marker` query parameter on `/get` and honor the full delays.
  Both the AO worker and selected EP target must reach it. Private cluster
  addresses are unsuitable for the container's current destination policy.
- `E2E_HTTP_CREDENTIAL_ID`: project credential UUID containing a bearer token
  accepted by the fixture's `/bearer-check` endpoint. That endpoint must reject
  an absent or incorrect token and return only `{"authenticated": true,
  "args": {"marker": "<query marker>"}}` on success. Never return the token.
  Required acceptance exercises the binding in flat and two-iteration
  workflows.
- `E2E_POLL_TIMEOUT`: optional maximum wait per polling phase (defaults to
  180s).

From `backend/`, with those inputs set in the local environment:

```sh
uv run pytest tests/e2e/execution_plane/test_http_workflow.py -v
```

Collection, model validation and static checks can run without a cluster. They
are preparation only and must not be reported as live acceptance success.

### Output mapping and retries

AO requests the full HTTP result from EP, validates it, then applies the saved
workflow output mapping before completing Temporal. This applies to immediate
results and completion callbacks. Selected outputs never replace the full
contract retained by EP. Structured failure outputs are projected as well.

New workflow histories opt into classified HTTP retries. A transient result can
start another request only for GET, HEAD or OPTIONS, or when the handler proves
the request did not start. POST and other methods with uncertain outcomes
remain terminal. Submission, acknowledgement and protocol failures do not
cause a new HTTP request. Each attempt has a distinct work-item and callback
identity; monitoring and retry-from-failure still refer to the same logical
node and loop iteration. Older workflow histories preserve their previous
behavior.

Run required acceptance from `backend/` with:

```sh
make test-e2e-http-required
```

This command fails on missing AO authentication, EP configuration or fixture
inputs rather than reporting optional infrastructure skips as acceptance. It
needs an existing seeded deployment and does not provision one. Configure a
successful run as a required deployment check before promoting the draft.

`.github/workflows/http-ep-acceptance.yml` can be called by the deployment
pipeline or dispatched against an existing test deployment. It accepts AO/EP
URLs, the fixture URL, target UUID and credential UUID, and requires
`HTTP_EP_ADMIN_PASSWORD`, `HTTP_EP_SERVICE_TOKEN` and `HTTP_EP_CA_PEM` secrets.
Missing inputs fail before pytest's API-readiness fixtures run. The caller must
deploy the matching runtime and approved HTTP image first. Repository
deployment secrets and required-check configuration must be supplied by the
environment owner; defining this workflow alone does not make live acceptance
a required pull-request gate.

The local EP E2E runner imports `RELATED_IMAGE_HTTP_REQUEST` into kind using
its exact digest. Configure the same image reference in the AO deployment
before seeding the HTTP Action. Registry authentication must permit `podman
pull` of that reference. `E2E_HTTP_REQUIRED=1` also requires this image when
running the local EP stack.

### Workflow designer configuration

The HTTP step's Execution tab reuses the execution-target selector. Native HTTP
keeps execution in the orchestrator worker. Required target selects EP
placement. For EP bearer authentication, select an existing project-scoped
HTTP Bearer Token credential; the designer stores it as a
`syntara.http.bearer` binding. No separate HTTP integration is required. The
bound token is available to the selected HTTP Action for the configured
destination. Switching execution mode clears the authentication selection so
the native and EP credential forms remain distinct.

Target and bearer binding survive save and reopen. Unedited HTTP query
parameters are retained when editing the step.
