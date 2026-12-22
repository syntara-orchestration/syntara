# Extensions introduced by the Execution Plane repository split

This document separates capabilities inherited from the Execution Plane integration from
the code needed to make Syntara and EP independent services. Code links point to the
current development branches.

## Split-specific extensions

| Extension | What the split adds | Code |
| --- | --- | --- |
| Standalone EP HTTP service | A separately started API with its own settings, lifespan, health checks, auth, and versioned work/target/binding routes. Syntara and EP no longer share a Python process or database session. | [EP app and routes](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/api/main.py), [Syntara HTTP client](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/execution_plane/client.py) |
| Service identity and project authorization | Syntara sends short-lived scoped tokens; EP validates issuer, audience, client identity, project grants, and operation scopes. | [Syntara token/client](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/execution_plane/client.py), [EP validation](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/api/auth.py) |
| Syntara REST facade | Syntara retains its user-facing endpoints and project authorization, then proxies permitted operations to EP over HTTP rather than importing EP registries. | [Syntara facade](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/api/execution_plane_facade.py) |
| Durable, idempotent dispatch | Syntara persists the first encrypted request before submit, retries with a stable request ID, and reuses the frozen payload/image. EP scopes idempotency by client/project/request and rejects a conflicting payload. | [Syntara dispatch construction](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/workflows/workflow_engine/activities/ep/ep_dispatch_activity.py), [Syntara bridge binding](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/execution_plane/bridge.py), [EP WorkStore](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/work_store.py) |
| Versioned Syntara-to-node invocation | Syntara constructs `{invocation, image, output_config}` with workflow/run/activity context, runtime settings, timeout, and output cap. Script is the only dispatched type in release one. | [Syntara invocation builder](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/workflows/workflow_engine/activities/ep/ep_dispatch_activity.py), [EP request validation](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/api/schemas.py) |
| Payload-at-rest encryption | EP encrypts persisted invocation payloads and migrates existing WorkItem payloads with an EP-owned key. This extends management-credential encryption to script inputs. | [Encrypted payload type](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/models/encrypted_payload.py), [migration](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/migrations/versions/g3c4d5e6f7a8_encrypt_work_payload_and_fence_claims.py) |
| Independent completion callback | EP commits result and completion outbox state, then calls Syntara. Syntara persists/deduplicates callback inbox events and bridges them to the original Temporal activity; EP has no Temporal task token or Temporal connection. | [EP completion delivery](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/event_delivery.py), [Syntara callback bridge](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/execution_plane/bridge.py) |
| Independent database and migration ownership | EP runs its own migration chain and runtime/migrator roles in an EP database on the existing PostgreSQL server. Syntara no longer connects to EP tables. | [EP database bootstrap](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/containers/postgres/create_database.sql), [EP migrations](https://github.com/syntara-orchestration/syntara-execution-plane/tree/devel/src/execution_plane/migrations/versions), [separate compose services](https://github.com/syntara-orchestration/syntara/blob/devel/podman-compose.yml) |
| Claim fencing and unknown-outcome handling | EP renews leases and fences WorkItem updates by owner/generation. It retries only failures known to be before Execute; uncertain gRPC outcomes become `reconciliation_required`, are delivered through the callback outbox, and fail the Syntara activity explicitly instead of leaving it waiting or starting a duplicate execution. | [WorkStore state transitions and outbox](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/work_store.py), [EP worker dispatch handling](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/worker.py), [Syntara callback/status reconciliation](https://github.com/syntara-orchestration/syntara/blob/devel/backend/src/syntara/execution_plane/bridge.py) |
| Independent resource-cleanup state | Backend Job name/UID and cleanup state are stored separately from WorkItem result. The EP worker persists a received result before cleanup, and a reconciler removes old NetworkPolicies only after Jobs and Pods disappear. | [WorkItem resource state](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/models/work_item.py), [cold-start reconciler](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/worker_manager/vanilla_k8s/reconciler.py) |
| Cold-start Kubernetes Job wrapper | A single-attempt Job is an internal provisioning resource for one attempt; the WorkItem contract remains independent of Pod lifecycle so a later manager can attach to a warm worker. | [Vanilla Kubernetes transport](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/worker_manager/vanilla_k8s/transport.py), [WorkerManager boundary](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/worker_manager/base.py) |
| Per-attempt NetworkPolicy | EP installs a policy before the Job, denies ingress, allows DNS and configured CIDRs, and records cleanup independently. Target CNI enforcement still needs live validation. | [NetworkPolicy construction and cleanup](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/worker_manager/vanilla_k8s/transport.py), [egress validation](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/src/execution_plane/config.py) |
| Standalone deployable artifact | EP is a standalone Python package and image with API, worker, and migration processes. Syntara compose/build helpers use the separate EP checkout. | [EP package metadata](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/pyproject.toml), [EP Containerfile](https://github.com/syntara-orchestration/syntara-execution-plane/blob/devel/Containerfile), [EP Kubernetes base](https://github.com/syntara-orchestration/syntara-execution-plane/tree/devel/deploy/kubernetes/base) |

## Functionality moved from the feature branch

The feature branch already contains the gRPC node protocol, the
`vanilla_k8s` worker manager, typed Kubernetes placement, hardened workload
Pods, and node result mapping. Those capabilities are being moved into the
standalone repository; they are not service-split inventions. In particular,
the source tree already has the [node protocol and port-forward transport](https://github.com/syntara-orchestration/syntara/blob/f5d290abfab300a41c482ba3dfe4bc974b85e8be/backend/execution-plane/src/execution_plane/node_protocol/client.py)
and the [Vanilla Kubernetes backend](https://github.com/syntara-orchestration/syntara/tree/f5d290abfab300a41c482ba3dfe4bc974b85e8be/backend/execution-plane/src/execution_plane/worker_manager/vanilla_k8s).

The split changes ownership and transport between services: Syntara-to-EP is HTTP,
while EP-to-node remains gRPC. The initial deployment keeps one PostgreSQL
server but separates the EP database and roles. It configures Syntara as the first
client and enables script execution only.

## Validation status

These changes have not yet been validated as a combined Syntara + EP deployment on
a live CNI-enforcing cluster. A successful HTTP unit test or mocked
Kubernetes test does not establish callback routing, real gRPC port-forward,
NetworkPolicy enforcement, migration safety, or crash recovery across both
services. The combined test matrix is recorded in the migration plan and
remains release evidence to collect.
