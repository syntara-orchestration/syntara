# HTTP Execution Plane Action

`RELATED_IMAGE_AO_HTTP` supplies the Konflux `ao-http` workload image to built-in
Action seeding. The legacy `RELATED_IMAGE_HTTP_REQUEST` name is also accepted
for existing operator deployments. If neither image reference is present, the
development image `quay.io/aap/ansible-automation-platform/ao-http-rhel9:devel`
is used. The HTTP Action, IntegrationType and CredentialRecipes are always
registered so HTTP dispatch is available to new workflows.

The packaged Action, HTTP CredentialRecipes and its Execution Plane registry
IntegrationType must match the HTTP step container. That registry
IntegrationType groups credential recipes for an Action; it does not create a
Syntara integration instance. Registry records are seeded together. Reseeding
updates the configured image reference and manifests while preserving registry
IDs.

Release integration should have the operator forward the approved `ao-http`
image from its bundle into the backend migration job. The development tag is a
fallback for development environments; release deployments should supply their
approved image reference.

## Dispatch and credentials

All new HTTP executions run through the registered HTTP Action. An explicit
`execution_profile` selects its target; without one, EP uses its configured
default target. The workflow records a Temporal patch before adding the
execution ID to the HTTP activity, and tracks EP HTTP activities for
cancellation. Earlier workflow histories retain their recorded native or
explicit-target route during replay.

The EP Action accepts public HTTP requests and the generic
`syntara.http.credential` recipe. It supports the existing HTTP Bearer Token,
HTTP Basic Auth, LLM Provider API key, and Secret URL credential types. A
workflow node can bind a project credential directly:

```json
{
  "method": "GET",
  "url": "https://api.example.com/status",
  "credential_bindings": [
    {
      "credential_recipe_id": "syntara.http.credential",
      "credential_ref": "<project credential UUID>"
    }
  ]
}
```

Omit `execution_profile` to use EP's default target, or set it to select a
specific target.

The shared credential callback checks that the recipe and credential are bound
to this workflow node, that the credential belongs to the execution project,
and that it remains enabled. It decrypts the credential only after those
checks. Existing `syntara.http.bearer` bindings are converted to the generic
recipe when dispatched. HTTP credentials are not pinned to a URL origin,
matching the existing HTTP step's credential behavior; the configured
destination still passes through the Action's SSRF protections. Use HTTPS
whenever a request sends credentials.

The EP dispatch copies only declared HTTP Action inputs. Header-based
authentication and credentials embedded in the URL are rejected; use a stored
credential binding instead. Header values must be strings. Query parameter
values can be strings, numbers, booleans or null, matching the existing HTTP
step's coercion. AO validates the full Action result before applying the
workflow output mapping. An empty `outputs: {}` suppresses executor fields;
expressions use the same `result` namespace as the existing HTTP step. The
container applies public-destination validation, including redirect checks, and
response limits.
Missing Action seeds and failed submissions produce errors rather than falling
back to AO's HTTP handler.

## Live acceptance suite

The suite is `backend/tests/e2e/execution_plane/test_http_workflow.py`. It
creates temporary workflows and deletes them after each test, cancelling any
unfinished executions first. Successful requests need a claimed and completed
EP work item. The acceptance suite checks both the configured default target
and an explicitly pinned target. Other cases cover upstream errors, request
timeouts, cancellation, output mapping, retries and loop correlation.

Before running, deploy the HTTP runtime branch and approved seeded image into a
test AO/EP installation. Provide `APP_BASE_URL`, `APP_ADMIN_PASSWORD_PATH` (or
`ADMIN_PASSWORD`), `EP_API_URL`, `EP_API_CA_FILE`, and `EP_SERVICE_TOKEN` or
`EP_AO_JWT_PRIVATE_KEY_FILE`. The JWT material must match the test deployment.
Do not print credentials into logs or put them in workflow parameters.

HTTP-specific inputs:

- `E2E_HTTP_TARGET_ID`: UUID of a ready EP target in the test deployment. It
  must be the configured default target for the default-placement case; the
  explicit-placement case also pins this target directly.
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
needs an existing seeded deployment and does not provision one. Run it manually
or from the deployment pipeline that provisions the test environment.

The local EP E2E runner imports `RELATED_IMAGE_AO_HTTP` (or the legacy
`RELATED_IMAGE_HTTP_REQUEST`) into kind using
its exact digest. Configure the same image reference in the AO deployment
before seeding the HTTP Action. Registry authentication must permit `podman
pull` of that reference. `E2E_HTTP_REQUIRED=1` also requires this image when
running the local EP stack.

### Workflow designer configuration

The HTTP step's Execution tab uses the execution-target selector. Leave target
affinity unset to use EP's default target, or select a target explicitly. The
Parameters tab's credential selector accepts existing project-scoped HTTP
Bearer Token, HTTP Basic Auth, LLM Provider, and Secret URL credentials. It
stores the reference as a `syntara.http.credential` binding. No per-URL HTTP
integration is required. A Secret URL credential supplies the URL, which is
not stored in the workflow definition.

Target and credential binding survive save and reopen. Unedited HTTP query
parameters are retained when editing the step.
