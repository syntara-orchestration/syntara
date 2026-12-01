# HTTP container registry seeding

`RELATED_IMAGE_HTTP_REQUEST` opts the HTTP Action into the existing verified
built-in Action seeder. Set it to the approved repository-qualified image digest
and add `syntara.http-request.http-request` to the image policy configured by
`APP_SCRIPT_IMAGE_POLICY_PATH`. Python and Bash image inputs remain required by
the existing seeder. Without the HTTP image input, HTTP registry assets are not
installed. Without the policy file, built-in Action seeding is skipped.

The packaged Action, HTTP IntegrationType and bearer CredentialRecipe match the
HTTP step container. All configured image references are verified before any
writes. Registry changes commit together; reseeding advances managed image
references while preserving administrator pins.

Seeding alone does not switch workflow HTTP requests to the Execution Plane.
Existing HTTP nodes without an execution profile keep their native executor.
Installing the bearer recipe does not create an HTTP integration instance or
enable credentialed dispatch. See the explicit opt-in contract below.

Release integration also requires the operator to forward the HTTP image from
its bundle into the backend migration job. The release must supply the signed
image, approved digest and public verification key; this change supplies no
placeholder digest or mutable tag.

## Explicit execution-target opt-in

An HTTP node with an `execution_profile` selecting an `execution_target` executes
through the seeded HTTP Action. Nodes without a profile retain the existing HTTP
executor even when the Action is installed. The workflow records a Temporal patch
before adding the execution ID to the HTTP activity, and tracks only opted-in
HTTP activities for EP cancellation.

The EP path supports public HTTP requests and explicit bearer bindings. Credentialed nodes select an HTTP integration through `integration_id` and supply one `syntara.http.bearer` entry in `credential_bindings`. The reference must equal the integration's selected `management_credential_id`. The integration must be enabled and visible to the execution project, and the credential must be an enabled HTTP Bearer Token in that project.

AO obtains `httpEndpoint` from the stored integration and compares the request's HTTPS origin before submission. EP receives the reference only. The HTTP handler reads the bearer document through the SDK callback, where AO checks the pairing again and returns `{"token": "..."}`. The Temporal dispatch path skips eager secret resolution for EP HTTP using a history patch.

Create the HTTP integration through the integrations API with `integration_type: http`, `configuration: {integration_type: http, base_url: "https://api.example.com"}`, and the selected bearer credential reference. Existing integration API authorization governs this operation. Then use these node parameters, substituting real IDs:

```json
{
  "method": "GET",
  "url": "https://api.example.com/status",
  "integration_id": "<integration UUID>",
  "credential_bindings": [
    {
      "credential_recipe_id": "syntara.http.bearer",
      "credential_ref": "<same credential UUID as the integration>"
    }
  ],
  "execution_profile": {
    "type": "execution_target",
    "execution_target_id": "<target UUID>"
  }
}
```

The first credentialed contract requires explicit bindings and HTTPS with system certificate verification. Header and query values must be strings. AO validates the full Action result before applying the workflow output mapping. An empty `outputs: {}` suppresses executor fields; expressions use the same `result` namespace as native HTTP. The container applies public-destination validation, including redirect checks, and response limits. Standard authentication headers, URL credentials, legacy `credential_id`, and caller-provided secrets are rejected by this dispatch path. Missing seeds, image-policy rejection, and failed submission produce errors.

## Live acceptance suite

The HTTP suite is `backend/tests/e2e/execution_plane/test_http_workflow.py`.
It creates temporary workflows and deletes them after each test, cancelling any
unfinished executions first. Successful EP requests must have a claimed/completed
work item with the exact execution UUID and selected target; native requests must
have no corresponding EP work item. Additional cases cover upstream errors,
request timeouts and cancellation. Failure cases disable retries deliberately;
these tests do not establish complete native-versus-EP retry equivalence.

Before running, deploy the HTTP runtime branch and approved seeded image into a
test AO/EP installation. Provide the existing suite inputs: `APP_BASE_URL`,
`APP_ADMIN_PASSWORD_PATH` (or `ADMIN_PASSWORD`), `EP_API_URL`, `EP_API_CA_FILE`,
and `EP_SERVICE_TOKEN` or `EP_AO_JWT_PRIVATE_KEY_FILE`. The JWT material must match
the test deployment. Do not print credentials into logs or put them in workflow
parameters.

HTTP-specific inputs:

- `E2E_HTTP_TARGET_ID`: UUID of a ready EP target in the test deployment.
- `E2E_HTTP_BASE_URL`: operator-owned public HTTPS httpbin-compatible fixture
  supporting `/get`, `/status/503`, `/delay/10` and `/delay/30`. The fixture must
  echo the `marker` query parameter on `/get` and honor the full delays. Both the
  AO worker and selected EP target must reach it. Private cluster addresses are
  unsuitable for the container's current destination policy.
- `E2E_HTTP_INTEGRATION_ID`: stored HTTP integration UUID for the fixture origin,
  selecting an enabled HTTP Bearer Token credential visible to the test project.
  The operator fixture must additionally implement `/bearer-check`: reject an
  absent/incorrect bearer token, and return only `{"authenticated": true,
  "args": {"marker": "<query marker>"}}` on success. Never return the token.
  Required acceptance exercises this binding in flat and two-iteration workflows.
- `E2E_POLL_TIMEOUT`: optional maximum wait per polling phase (defaults to 180s).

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
the request did not start. POST and other methods with uncertain outcomes remain
terminal. Submission, acknowledgement and protocol failures do not cause a new
HTTP request. Each request attempt has a distinct work-item/callback identity;
monitoring and retry-from-failure still refer to the same logical node and loop
iteration. Retry limits and exponential backoff follow the node retry policy.
Older workflow histories preserve their previous behavior.

Run required acceptance from `backend/` with:

```sh
make test-e2e-http-required
```

This command fails on missing AO authentication, EP configuration or HTTP fixture
inputs rather than reporting optional infrastructure skips as acceptance. The
suite also checks mapped and suppressed output against the complete EP result.
It needs an existing seeded deployment; it does not provision one. Configure its
successful run as a required deployment check before promoting the draft.

`.github/workflows/http-ep-acceptance.yml` can be called by the deployment
pipeline or dispatched against an existing test deployment. It accepts AO/EP
URLs, the fixture URL, target UUID and HTTP integration UUID, and requires `HTTP_EP_ADMIN_PASSWORD`,
`HTTP_EP_SERVICE_TOKEN` and `HTTP_EP_CA_PEM` secrets. Missing inputs fail before
pytest's API-readiness fixtures run. The caller must deploy the matching runtime
and approved HTTP image first. Repository deployment secrets and required-check
configuration must be supplied by the environment owner; defining this workflow
alone does not make live acceptance a required pull-request gate.

The local EP E2E runner imports `RELATED_IMAGE_HTTP_REQUEST` into kind using
its exact digest. Configure the same approved digest and image policy in the AO
deployment before seeding the HTTP Action. Registry authentication must permit
`podman pull` of that reference. `E2E_HTTP_REQUIRED=1` also requires this image
when running the local EP stack.

### Workflow designer configuration

The HTTP step's Execution tab reuses the execution-target selector. Native HTTP
keeps execution in the orchestrator worker. Required target selects EP placement.
For EP bearer authentication, select an existing HTTP integration. The designer
binds its management credential using the HTTP bearer recipe. Leaving integration
empty configures an unauthenticated request. Switching execution mode clears the
authentication selection so native and EP credential contracts remain distinct.

Target, integration and bearer binding survive save/reopen. Unedited HTTP query
parameters are retained when editing the step. Create the trusted HTTP integration
in Configuration → Integrations by choosing HTTP, entering its HTTPS origin and
selecting an HTTP Bearer Token credential. The same configuration is also
available through the integrations API.
