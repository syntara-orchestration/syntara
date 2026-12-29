# Syntara

A distributed multi-agent system. Syntara enables coordinated AI agents to work together on complex tasks.
[![Maintained](https://img.shields.io/badge/Maintained%3F-yes-green.svg)](https://GitHub.com/syntara-orchestration/syntara/graphs/commit-activity)
[![CI](https://github.com/syntara-orchestration/syntara/actions/workflows/ci.yml/badge.svg)](https://github.com/syntara-orchestration/syntara/actions/workflows/ci.yml)
[![Python Version](https://img.shields.io/badge/python-3.12%20%7C%203.13%20%7C%203.14-blue.svg)](https://pypi.python.org/pypi/)
[![Code style: ruff](https://img.shields.io/badge/code%20style-ruff-000000.svg)](https://github.com/astral-sh/ruff)
[![Ruff](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/astral-sh/ruff/main/assets/badge/v2.json)](https://github.com/astral-sh/ruff)

## Architecture

Syntara is built with Python 3, FastAPI, SQLModel, and PostgreSQL.

The system follows a domain-driven design with automatic router discovery and standardized patterns.

### Key Technologies

- [**Python 3**](https://www.python.org/) - Core language
- [**FastAPI**](https://fastapi.tiangolo.com/) - Web framework with automatic OpenAPI generation
- [**SQLModel**](https://sqlmodel.tiangolo.com/) - Unified data modeling (combines Pydantic + SQLAlchemy)
- [**PostgreSQL 15**](https://www.postgresql.org/) - Primary database with async support
- [**Temporal**](https://temporal.io/) - Workflow orchestration engine for reliable multi-step task coordination
- [**uv**](https://docs.astral.sh/uv/) - Package management and execution
- [**Alembic**](https://alembic.sqlalchemy.org/) - Database migrations

### Project Structure

```
src/
└── syntara/
    ├── agent_orchestrator/    # Agent lifecycle management and request routing
    ├── api/                   # Legacy FastAPI routes (favour use of "domains")
    ├── audit/                 # Audit event tracking for system activities and user actions
    ├── core/                  # Base models, router discovery, database, utilities
    ├── example/               # Example implementations and WebSocket demos
    ├── files/                 # File management and document processing
    ├── invocations/           # Agent invocation tracking and execution
    ├── schemas/               # OpenAPI schema definitions for all domains
    ├── telemetry/             # Telemetry event collection and transmission
    ├── tool_manager/          # Tool provider interfaces and configuration
    ├── workflows/             # Temporal workflow definitions and engine
    └── ws/                    # WebSocket connection handling
```

### Domains

Each domain represents a set of related functionality and follows a consistent structure:

**Current domains:**
- **agent_orchestrator** - Manages agent lifecycle and routing requests to appropriate agents
- **audit** - Audit event tracking for system activities and user actions
- **files** - File management and storage operations
- **invocations** - Agent invocation tracking and execution history
- **tool_manager** - Tool provider interfaces and configuration
- **workflows** - Temporal workflow definitions and execution

```
src/syntara/{domain}/
├── router.py              # FastAPI routes (auto-discovered)
├── models/                # SQLModel classes
└── services/              # Business logic
```

**Router Discovery**: Routers in `src/syntara/{domain}/router.py` or `src/syntara/api/v1/{module}.py` are automatically discovered and registered.

## Developer Workflow

This project uses `uv` for dependency management and provides a comprehensive Makefile for development tasks.

### Prerequisites

- Python (3.12, 3.13, or 3.14)
- `uv` package manager
- [Podman](https://podman.io/docs/installation) (for rootless containers)
- `libmagic` C library (used by `python-magic` for file type detection; `uv` cannot install it):
  - macOS: `brew install libmagic`
  - Fedora/RHEL: `sudo dnf install file-libs`
  - Debian/Ubuntu: `sudo apt install libmagic1`
  - Windows: see [the Windows setup guide](../docs/windows-setup-guide.md)

  `make install` and `make check-deps` fail with these hints when it is missing.

### Installation

1. **Install uv** (if not already installed):
   ```bash
   curl -LsSf https://astral.sh/uv/install.sh | sh
   ```

2. **Clone and setup the project**:
   ```bash
   git clone git@github.com:syntara-orchestration/syntara.git
   cd syntara/backend
   make install
   ```

### Control-plane Kafka Worker

Run the standalone consumer process from `backend/` after installing dependencies
and applying database migrations:

```bash
APP_EVENTSTREAM_ENABLED=true uv run python -m syntara.eventstreams.consumer_entrypoint
```

Use the existing database, encryption-key, signing-key, and Temporal TLS settings
in `.env`. Each process registers a fresh UUID and claims a fair share of active
subscriptions through PostgreSQL placement leases. Redis reconciliation hints
are optional; PostgreSQL remains authoritative. There is no delivery cache.

Readiness follows registration and the first successful authoritative
reconciliation, including when the process owns no subscriptions. Broker
connections start independently. Interrupted handoffs recover when the same
source's uncommitted Kafka record is consumed again.

SIGINT/SIGTERM close reconciliation, placement claims, and admission immediately.
Cleanup marks membership draining and retains heartbeats and lease renewals through
bounded consumer drain. Consumers stop before their leases are released. A failed
draining write is retried best effort; if PostgreSQL stays unavailable, peers must
wait for membership expiry. Unresolved work is retained, and shared clients close
after bounded cleanup.

The backend image includes `start-event-stream-worker` and exec probes
`python -m syntara.eventstreams.consumer_health live|ready`. Probes use the worker's
loopback listener; readiness closes during shutdown and liveness does not contact
Kafka or Redis. Optional compose profiles use the launcher and provide
a disposable local Kafka fixture; see [local Kafka examples](samples/kafka/README.md)
and [worker operations](docs/kafka.md#worker-operations).
The AO operator's optional `spec.eventStreamWorker` requires this backend-image
packaging before enablement and supports independent sizing. No autoscaling or
per-subscription deployments are added.
Operator deployments and local compose pass `--termination-grace-period-seconds`
to the launcher so it can validate the shutdown budget before startup. Worker
tuning uses backend defaults rather than CRD fields.

### CEL Subscription Filters and Testing

The listener and test endpoint use the official CEL C++ engine through
`cel-expr-python`. There is no Python CEL interpreter fallback or custom wildcard
function. Use standard CEL equality, `startsWith()`, `endsWith()`, `contains()` and
RE2 `matches()`; regex matching searches for a substring unless anchored.

A Subscribe trigger saves one original expression:

```json
{
  "filter": {
    "expression": "input.key.text.startsWith('node-') || input.payload.value.severity == 'critical'"
  }
}
```

There is no filter ID or filter-format version. The backend does not add implicit
AND conditions. Cleared/whitespace-only expressions are normalized to `filter:
null` in workflow saves and published subscriptions. Non-empty source is preserved.
Publication rejects invalid CEL and statically known non-boolean return types;
input-dependent return types remain runtime checks.

On loading a subscription, the backend prepares the native expression once. It
reads the compiler's checked protobuf AST to identify safe key/header-only checks.
A mandatory AND operand can reject early only when it returns boolean false;
errors in extracted operands require full evaluation. OR, NOT, dynamic root
access and unsupported/deep AST structures fall back to full evaluation unless
the entire expression is independent of payload decoding. Original source is
never split or regenerated. Native AST descriptors and their regeneration command
are documented in `src/syntara/filtering/_proto/README.md`.

The listener recovers pending prepared executions before normal partition intake.
No-match and CEL evaluation-error outcomes then complete locally without per-record
PostgreSQL reads/writes, audit insertion or cache writes. They emit best-effort
INFO and ERROR system logs respectively, carrying safe record identity and revision.
Log failure does not block completion. New records require open lifecycle and
dependency gates. Closing admission stops new processing; already completed
records, including local CEL skips, may still commit during the bounded drain.
Every commit requires current Kafka ownership/assignment epoch, open dependency
checks and no recovery fence. Only the contiguous completed prefix can advance.
A new filter cannot abandon an already prepared execution. Decoding/schema failures
require a committed, claim-fenced delivery rejection before offset advancement.
Their system error log is best effort.
Uncommitted rejection writes and infrastructure failures hold the record for retry.
If an unbufferable record arrives after partition checks expire, the listener
rewinds it and refreshes recovery/lifecycle checks before filtering it again;
queue pressure alone does not create a database inspection marker for a CEL skip.
Deferring a record before inspection/admission also creates no permanent local
content hold: after shutdown, the next consumer can read the uncommitted record.

After successful decoding, `input.cloudevents` exposes normalized CloudEvents
attributes for both Kafka binary and structured JSON modes. Standard attributes
use paths such as `input.cloudevents.type` and `input.cloudevents.source`;
extensions use `input.cloudevents.extensions.priority`. Extension values retain
the decoder's canonical string representation. Event data remains under
`input.payload.value`, independently of Kafka keys and headers.

```cel
input.cloudevents != null &&
input.cloudevents.type == "order.created" &&
input.cloudevents.extensions.priority == "3" &&
input.payload.value.amount > 1000
```

Equivalent events in either mode use the same expression. Before decoding, on
decode failure, and for ordinary JSON, `input.cloudevents` is null. Attribute
conditions run after decoding; only safe key/header conditions can reject early.
Guard attribute access with `input.cloudevents != null` when the topic also
contains ordinary JSON. Filtering does not change the workflow envelope or its
original Kafka value, key, headers, or metadata.

Authenticated callers can use `POST /api/v1/filtering/test` without workflow,
project, Integration or Credential permissions. Supply required JSON as `input`;
it is bound directly, with no wrapping, Kafka decoding, schema validation or
CloudEvents conversion. The expression is optional; omitted, null, empty or
whitespace-only expressions return Match.

```json
{
  "expression": "input.payload.value.severity == 'critical'",
  "input": {
    "payload": {"value": {"severity": "critical"}}
  }
}
```

Responses contain `outcome` (`match`, `no_match`, `evaluation_error`) and a safe
`error_code` for evaluation errors. Invalid requests/CEL return HTTP 422. Compiler
errors use problem details with a safe `code` and optional one-based `line` and
`column`; source excerpts and sample contents are never returned or logged.

Saved and test CEL expressions are limited to 16,384 characters. Oversized
expressions are rejected before compilation. No filtering-specific sample-size
limit or evaluation timeout is added. General API, workflow, broker, message and
queue protections still apply.
Nested predicates can be expensive; native evaluation is not a hard CPU budget.
JSON integers outside the native signed 64-bit domain produce `filter_invalid_input`
without rounding or string conversion. Standard CEL presence checks use
`has(input.field)` or `"field-name" in input`; `has(input["field-name"])` is invalid.
Mixed unresolved errors follow native CEL selection rules; no custom error
priority is added.

### Dependency Management

This project uses `uv` for dependency management with two key files:

- **`uv.lock`** - The source of truth for exact dependency versions (managed by uv)
- **`requirements.txt`** - Production dependencies exported from `uv.lock` (for hermetic container builds)

**Keeping files in sync:**

The `requirements.txt` file **must always be in sync** with `uv.lock`. This is enforced automatically:

```bash
# Manually sync requirements.txt (if needed)
make sync-requirements

# Pre-commit hook automatically does the sync when uv.lock changes and CI will fail if requirements.txt is out of sync
```

### Quick Start

**Option 1: Full Stack with Containers (Recommended)**

Container images are not published to a public registry. Build them locally with `make build-images`, `podman-compose up --build` from the repo root, or `podman-compose -f frontend/compose.yml up --build` for frontend only. No registry login is required.

```bash
# Build container images (required before first run)
make build-images
```

```bash
# Start the full stack, including the separate EP API and worker containers
make run-all
```

**Option 2: Local Development**
```bash
# Install dependencies and setup project
make install

# Start PostgreSQL, Redis, Temporal (server, UI, and workers), moto, and the MCP servers in the background.
# Returns once every service is healthy.
make services-run

# Start the development server (runs migrations and seeders first)
make dev

# Run tests
make test-all

# Check code quality
make lint
```

> **Note:** `make dev` needs PostgreSQL to be accepting connections before it starts, because it runs migrations first. The API server also requires Redis for authentication and streaming, and Temporal to run workflows. Authorization is evaluated in-process via regopy from `src/syntara/authz/rego/authz.rego`.

### Execution Plane development

Execution Plane is an independent service in the public
[syntara-execution-plane repository](https://github.com/syntara-orchestration/syntara-execution-plane).
AO installs the separate `execution-plane-client` contract library from the
upstream `v0.1.4` Git tag declared in `pyproject.toml`. `uv.lock` records the resolved
commit for reproducibility; `make install` fetches it automatically.
`make sync-requirements` exports hashed packages to `requirements.txt` and pinned
Git packages to `requirements-vcs.txt` for Hermeto's separate prefetch passes.
Offline builds extract the client package from that prefetched Git archive.
It does not install or import the EP implementation package. The optional sibling
checkout is used only when developing both services locally or building a local
container image; deployed AO instances consume the configured EP image and API.

The first iteration can keep one PostgreSQL server, but it creates a separate
`execution_plane` database with dedicated migration and runtime roles. Configure
`EP_REPOSITORY` if the EP checkout is not at `../syntara-execution-plane`.

For host-based local development, start the supporting containers and then run
from the Syntara repository root:

```bash
make services-up
make dev
```

`make dev` runs the AO API/workers and starts the EP API and worker from their
separate repositories. The EP worker delivers completion commands back to AO over
the configured mTLS callback. Set `APP_EP_API_URL` and the EP runtime/migration
database URLs in the backend environment when using a non-default setup.

For the complete containerized stack, build the local images and run:

```bash
make build-images
make -C backend run-all
```

The compose file consumes one EP image for its independent migration job, API,
and worker containers. Production deployments should configure `EP_IMAGE` to an
immutable image tag or digest published by the EP repository; they do not need
the EP source checkout. The EP repository contains its own compose and Kubernetes
base manifests and owns EP migrations, runtime configuration, and release assets.

#### Running locally with a kind-hosted Kubernetes target

The EP API and worker can run in the Syntara Podman stack while the EP worker
dispatches workloads to a local [kind](https://kind.sigs.k8s.io/) cluster. This
requires the Syntara and `syntara-execution-plane` repositories to be checked
out as sibling directories:

```text
<workspace>/syntara/
<workspace>/syntara-execution-plane/
```

Create the kind cluster and its workload namespace and ServiceAccount from the
`syntara-execution-plane` checkout:

```bash
cd ../syntara-execution-plane
kind create cluster --name ep
kubectl config view --minify --raw \
  -o jsonpath={.clusters[0].cluster.server}
kubectl apply -f deploy/kubernetes/execution-target/rbac.yaml
kubectl create token syntara-dispatcher -n execution-plane --duration=48h
kubectl config view --minify --raw \
  -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d
make image
```

The `kubectl config view` server value is useful for host-side diagnostics, but
do not use its `https://127.0.0.1:<port>` value as the Syntara Integration
endpoint. The EP worker runs in a Podman container and reaches kind through the
kind network. For the cluster above, use:

```text
https://ep-control-plane:6443
```

From the Syntara checkout, initialize the application and start the kind-aware
full stack:

```bash
cd ../syntara
export EP_IMAGE='localhost/execution-plane:dev'
export APP_INTEGRATION_URL_ALLOWED_HOSTS='["ep-control-plane", "mcp-server"]'
make setup
make -C backend run-all-kind
```

`run-all-kind` applies `podman-compose.kind-demo.override.yml`. The override
attaches `syntara`, `temporal-worker`, `temporal-background-worker` (all needed
for Integration endpoint validation), `execution-plane-api`, and
`execution-plane-worker` to the external `kind` network while retaining the
normal project network for database and Temporal connectivity. Recreate the
stack after changing the override or the Integration endpoint.

When registering the OpenShift Integration in Syntara, use:

| Field | Value |
|---|---|
| Endpoint | `https://ep-control-plane:6443` |
| Credential | The `syntara-dispatcher` ServiceAccount token |
| CA certificate | The decoded `certificate-authority-data` from kind |

The Integration endpoint hostname must match the kind cluster container name.
For a differently named cluster, replace `ep-control-plane` with the
corresponding `<cluster-name>-control-plane` container name and update
`APP_INTEGRATION_URL_ALLOWED_HOSTS` accordingly.

The workload namespace is not part of the OpenShift Integration. Set it on the
execution target's `placement.namespace` through
`/api/execution_plane/v1/execution_targets`.

### Execution Plane ownership and acceptance

AO owns its HTTP client, authorization, integration-sync outbox, and Temporal
activity completion. EP owns its HTTP API, database, cluster
credentials, accepted work, execution state, and completion-event outbox. The two
services have separate database URLs and database roles; the EP runtime has no AO
database or Temporal configuration.

AO constructs typed commands using `execution-plane-client` and sends their
`to_message()` envelopes to `POST /v1/commands`. Work uses the ActivityExecution
UUID as its command UUID. Receipts acknowledge handling; AO queries the work
resource for state and recovers that same resource after a duplicate submission.

`ExecutionPlaneIntegrationSync` remains the durable integration outbox. Each row
sends a `ClusterRegister` command with its stable row UUID, creation time, and
source revision. Full desired state, including disabled deletion records, allows
EP's ClusterBinding reconciler to handle creation, updates and deletion even
when requests arrive out of order. Observed status comes from `/v1/clusters/{id}`.

The `/api/execution_plane/v1/commands` callback URL accepts
`work.execute.completed` command envelopes. AO verifies the EP certificate and
participant identities, resolves the parent work UUID to its Temporal activity,
and returns a matching `TransportReceipt`. No command history is persisted.

The current script executor still runs scripts as child processes in the EP worker
container. Production readiness therefore requires the separate workload-pod
backend, network-policy enforcement, database grant verification, and end-to-end
recovery checks described in `execution-plane-service-isolation-plan.md`. The
manifests establish independent API, worker, and migration deployments, but do
not by themselves satisfy that workload isolation gate.

### Database Setup

The project includes a PostgreSQL 17 database for local development.

**Start database** (runs in foreground):
```bash
make db-run
# Press Ctrl+C to stop
```

**Reset database** (removes all data):
```bash
make db-clean
```

> **Seeding contract:** `python -m syntara.seed` (and any `--only` subset) must be idempotent, and
> re-runs after the initial seed must converge without duplicates. `--only builtin_workflows` is expected
> to be re-run after the initial seed from a process that can reach Temporal and runs the current
> release (an older build re-publishes old definitions as new versions); it re-asserts the seeded
> baseline via `authz`. A failed schedule sync is a warning by default. With `--strict`, the
> first built-in seeding error (validation, database, or schedule sync) aborts the command with
> a non-zero exit. Already committed definitions remain durable; later definitions are left
> for a subsequent run. Keep new seeders within this contract.

> **Schema baseline:** Alembic history was flattened into a single baseline. Databases
> created with the old revision chain cannot be upgraded in place — run `make db-clean`
> (or `podman compose down -v` for the full stack), then bring services back up so
> `alembic upgrade head` and seed run on an empty database.
> See [docs/standards/database.md](docs/standards/database.md#baseline).

**Database Configuration**:
The application uses these environment variables (with defaults):
- `APP_DB_USER` (default: `admin`)
- `APP_DB_PASSWORD` (default: `admin`)
- `APP_DB_HOST` (default: `localhost`)
- `APP_DB_PORT` (default: `5432`)
- `APP_DB_NAME` (default: `syntara_api`)
- `APP_DB_POOL_SIZE` (default: `10`)
- `APP_DB_MAX_OVERFLOW` (default: `20`)
- `APP_DB_POOL_TIMEOUT_SECONDS` (default: `30`)

You can override individual variables or set `APP_DATABASE_URL` directly:
```bash
export APP_DATABASE_URL="postgresql+asyncpg://user:pass@host:port/dbname?sslmode=require"
```

**Troubleshooting**:
- **Port conflict**: Copy `.env.example` to `.env` and change `APP_DB_PORT` to another value (e.g., 5433)
- **Container won't start**: Check the logs in the terminal where `make db-run` is running
- **Reset everything**: Stop the running database (Ctrl+C), then run `make db-clean`

### Data Modeling with SQLModel

**Important**: Syntara uses SQLModel as the single source of truth for both API schemas and database tables. **Never create separate Pydantic models** - SQLModel serves both purposes.

Most domain models should extend the `Resource` base class:

```python
from syntara.core.models import Resource

class ToolProvider(Resource, table=True):
    """Extends Resource with provider-specific fields."""
    __tablename__ = "tool_providers"

    enabled: bool = Field(default=True)
    configuration: dict[str, Any] = Field(sa_type=JSONB)
    # Inherits: id, name, description, timestamps, ownership, labels
```


### Temporal Workflow Engine Setup

The project uses Temporal for workflow orchestration. You can run Temporal locally with PostgreSQL backend.

**Start Temporal server and UI** (runs in foreground):
```bash
make temporal-run
# Press Ctrl+C to stop
```

**Start infrastructure services** (database + cache + Temporal + Syntara workers in background):
```bash
make services-run
# View logs: make services-logs
# Stop services: make services-stop
```

**Run Temporal worker separately** (for development without containers):
```bash
uv run python -m syntara.workflow_runtime.workers.worker
# Or use: make worker-run
```

**Temporal Configuration**:
The application uses these environment variables (with defaults):
- `APP_TEMPORAL_ADDRESS` (default: `localhost:7233`)
- `APP_TEMPORAL_NAMESPACE` (default: `default`)
- `APP_TEMPORAL_PORT` (default: `7233`)
- `APP_TEMPORAL_UI_PORT` (default: `8081`)
- `APP_TASK_QUEUE` (default: `orchestrator-workflow-queue`)

**Access Temporal UI** (Development/Debugging Only):
Once Temporal is running, access the web UI at: http://localhost:8081

The UI is for **local development and debugging only**. The local UI allows you to:
- Monitor workflow executions in real-time
- View workflow history and activity details
- Debug failed workflows
- Query and filter workflows

**View individual service logs**:
```bash
make db-logs          # Database logs
make temporal-logs    # Temporal server and worker logs (containerized)
make temporal-ui-logs # Temporal UI logs
```

**Clean up Temporal data**:
```bash
make temporal-clean  # Stop Temporal server and UI only
make services-clean  # Stop and remove all data (database + temporal)
```

### Containerized Deployment

Syntara provides a complete containerized stack using `podman-compose` for easy deployment and development.

#### Available Services

The `podman-compose.yml` defines the following services:

| Service | Description | Port | Image |
|---------|-------------|------|-------|
| **database** | PostgreSQL 15 database | 5432 | `postgres:15` |
| **redis** | Cache service | 6379 | `redis-6-c9s` |
| **temporal** | Temporal workflow engine | 7233 | `temporalio/auto-setup:1.25.1` |
| **temporal-ui** | Temporal web UI (dev only) | 8081 | `temporalio/ui:2.31.2` |
| **temporal-worker** | Temporal workflow worker | - | Built from `containers/syntara/Containerfile` |
| **execution-plane-db-init** | Creates the EP database and separate database roles | - | PostgreSQL image |
| **execution-plane-migrate** | EP-owned schema migration job | - | Published or locally built EP image |
| **execution-plane-api** | Versioned EP HTTP API | 8001 | Published or locally built EP image |
| **execution-plane-worker** | EP controller and completion delivery | - | Published or locally built EP image |
| **syntara** | Syntara API service | 8000 | Built from `containers/syntara/Containerfile` |
| **syntara-ui** | Syntara web interface | 8080 | Built from `../frontend/packages/syntara-ui/Containerfile` |

#### Container Commands

**Build container images** (required before first run):
```bash
make build-images
```

**Start all services** (foreground):
```bash
make run-all
# This expects the database and supporting services to be available, runs
# migrations and seed data, creates/registers the local Kind or Minikube
# cluster, and starts the containerized Execution Plane worker with the full
# stack.
# Access:
# - API: http://localhost:8000
# - UI: http://localhost:8080
# - Temporal UI: http://localhost:8081
# - Database: postgresql://admin:admin@localhost:5432/syntara_api
```

**Start all services** (background):
```bash
make services-run         # Start infrastructure services only
make services-logs        # View logs from all services
make services-stop        # Stop all services
make services-clean       # Stop and remove all data (destructive)
```

**Individual service logs**:
```bash
make db-logs              # Database logs
make temporal-logs        # Temporal server and worker logs
make temporal-ui-logs     # Temporal UI logs
```

#### Running Multiple Instances

You can run multiple isolated instances of Syntara simultaneously using the `PODMAN_PROJECT` environment variable. This is useful for:
- Running different feature branches side-by-side
- Maintaining separate dev/staging environments locally
- Testing interactions between multiple Syntara instances

**Example: Running two instances**:
```bash
# Terminal 1: Run default instance
make services-run
# Containers: syntara_database_1, syntara_temporal_1, etc.

# Terminal 2: Run a separate dev instance
PODMAN_PROJECT=syntara-dev make services-run
# Containers: syntara-dev_database_1, syntara-dev_temporal_1, etc.
```

**Note**: Each instance requires unique ports. Configure ports via `.env` file or environment variables to avoid conflicts:
```bash
# For the second instance
export PODMAN_PROJECT=syntara-dev
export APP_DB_PORT=5433
export APP_API_PORT=8001
export APP_UI_PORT=8081
export APP_TEMPORAL_PORT=7234
export APP_TEMPORAL_UI_PORT=8082
export APP_CACHE_PORT=6380
make services-run
```

**Environment Variables**:

All services can be configured via `.env` file or environment variables:
Set `APP_ENV_FILE_PATH` to point at an alternate `.env` file if you want Syntara to load settings from a non-default location.

```bash
# Project Configuration
PODMAN_PROJECT=syntara  # Project name for container orchestration (default: syntara)
                      # Use this to run multiple isolated instances of Syntara
                      # Example: PODMAN_PROJECT=syntara-dev make services-run

# API Configuration
APP_API_PORT=8000
APP_API_MAX_REQUEST_BODY_MB=10  # JSON/text POST/PUT/PATCH body limit in MiB (1-120)

# File Upload Limits
# Multipart body limit is (APP_FILE_UPLOAD_MAX_SIZE_MB x APP_FILE_UPLOAD_MAX_FILES) + 1 MiB, capped at 200 MiB.
APP_FILE_UPLOAD_MAX_SIZE_MB=10   # Valid range: 1-500 MiB per file
APP_FILE_UPLOAD_MAX_FILES=10     # Valid range: 1-100 files per request

# UI Configuration
APP_API_URL=http://localhost:8000
APP_UI_PORT=8080
APP_UI_IMAGE=localhost/syntara-ui
APP_UI_VERSION=latest

# Database Configuration
APP_DB_HOST=localhost
APP_DB_PORT=5432
APP_DB_USER=admin
APP_DB_PASSWORD=admin
APP_DB_NAME=syntara_api
APP_DB_POOL_SIZE=10
APP_DB_MAX_OVERFLOW=20
APP_DB_POOL_TIMEOUT_SECONDS=30

# Cache Configuration
APP_CACHE_PORT=6379

# Temporal Configuration
APP_TEMPORAL_ADDRESS=localhost:7233
APP_TEMPORAL_PORT=7233
APP_TEMPORAL_UI_PORT=8081
APP_TEMPORAL_NAMESPACE=default
APP_TASK_QUEUE=orchestrator-workflow-queue

# Logging
APP_FALLBACK_LOG_LEVEL=INFO
```

### LLM and Agent Configuration

Syntara uses LangChain with OpenRouter for intelligent agent responses. The GenericAgent handles information queries using various LLMs.

**OpenRouter Setup**:

1. **Get your API key** from [https://openrouter.ai/keys](https://openrouter.ai/keys)

2. **Configure environment variables**:
   ```bash
   # Copy the example environment file
   cp .env.example .env

   # Edit .env (LLM credentials are configured on workflow agentic nodes)
   APP_OPENROUTER_MODEL=anthropic/claude-sonnet-4.5  # default model
   APP_OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
   ```

3. **Available models** (see [https://openrouter.ai/models](https://openrouter.ai/models)):
   - `anthropic/claude-3.5-sonnet` - Best for complex reasoning (default)
   - `openai/gpt-4` - OpenAI's most capable model
   - `google/gemini-pro` - Google's flagship model
   - `meta-llama/llama-3-70b` - Open source alternative
   - Many more available through OpenRouter

**Agent Routing**:

Syntara automatically routes requests to the appropriate agent:
- **GenericAgent**: Information queries, questions, explanations
  - Uses LangChain + OpenRouter LLM
  - Returns natural language responses
  - Example: "What tools are available for deployment?"

- **WorkflowGeneratorAgent**: Workflow creation requests
  - Uses Temporal workflows
  - Returns structured workflow results
  - Example: "Deploy customer service app to production"

**LLM Configuration**:

LLM API keys are provided through the credential system — attach an LLM Provider
credential to the workflow's agentic node. No global API key env var is needed.

**Environment Variables**:
- `APP_OPENROUTER_MODEL` (default: `anthropic/claude-sonnet-4.5`)
- `APP_OPENROUTER_BASE_URL` (default: `https://openrouter.ai/api/v1`)

**Example API Usage**:

First, ensure database migrations have been run:
```bash
uv run alembic upgrade head
```

Then you can invoke agents:

```bash
# 1. Create an information query (routes to GenericAgent)
curl -X POST http://localhost:8000/api/v1/invocations \
  -H "Content-Type: application/json" \
  -d '{"prompt": "What is Docker?", "createdBy": "550e8400-e29b-41d4-a716-446655440000", "sessionId": "session-456"}'

# Response includes the invocation ID and result:
# {
#   "id": "4e51166b-f57f-4f19-a04a-69ae9afc6e2f",
#   "status": "completed",
#   "result": {
#     "type": "answer",
#     "content": "Docker is a platform that packages applications...",
#     "metadata": {"model": "anthropic/claude-3.5-sonnet"}
#   },
#   ...
# }

# 2. Get invocation details by ID (NOTE: This endpoint is for testing/debugging)
# Use the "id" field from the response above
curl 'http://localhost:8000/api/v1/invocations/4e51166b-f57f-4f19-a04a-69ae9afc6e2f'

# 3. Workflow request (routes to WorkflowGeneratorAgent)
curl -X POST http://localhost:8000/api/v1/invocations \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Deploy customer service app to production", "createdBy": "550e8400-e29b-41d4-a716-446655440000", "sessionId": "session-789", "contextData": {"environment": "production"}}'

# 4. List all completed invocations
curl 'http://localhost:8000/api/v1/invocations?status=completed'
```

**NOTE**: The GET `/api/v1/invocations/{id}` endpoint is designed for **testing and debugging**. In production, you would typically use WebSockets or Server-Sent Events for real-time result streaming instead of polling this endpoint.

**Field Names**: The API uses camelCase field names per the OpenAPI contract:
- `createdBy` (UUID) - user identifier (previously `user_id`)
- `sessionId` (string) - session identifier (previously `session_id`)
- `contextData` (object) - additional context (previously `context`)
- Response fields: `id`, `createdAt`, `updatedAt`, `startedAt`, `completedAt`, etc.

### Development Commands

| Command | Description |
|---------|-------------|
| `make help` | Show all available commands |
| `make build-images` | Build container images (required before first run) |
| `make install` | Complete setup from scratch |
| `make dev` | Run development server with auto-reload |
| `make test-all` | Run all tests |
| `make check-migrations` | Validate migrations (chain, heads, pending, round-trip) |
| `make lint` | Run linting and type checking |
| `make format` | Format code |
| `make init-worktree` | Initialize a new git worktree for parallel development |

### Running Tests

```bash
# Run all tests
make test-all

# Run only unit tests
make test-unit

# Run only integration tests
make test-integration

# Run only CLI tests
make test-cli

# Validate migrations (spins up a temporary DB via testcontainers)
make check-migrations
```

### Coverage Reporting

```bash
# Run all tests with combined coverage report (HTML)
make test-coverage-report

# Run all tests with coverage report (XML for CI)
make test-coverage

# Run tests by layer with separate coverage reports
make test-unit-coverage        # Unit tests only → htmlcov-unit/
make test-cli-coverage         # CLI tests only → htmlcov-cli/
make test-integration-coverage # Integration tests only → htmlcov-integration/
```

### Running End to End Tests

```bash
make test-e2e
```

If `APP_BASE_URL` is not set, the target automatically starts the database and dev server, waits for the API to be ready, runs the tests, then tears everything down. If `APP_BASE_URL` is already set, it runs the tests against that instance directly.

> **Note:** The E2E tests use an auto-generated Python API client. If you change the OpenAPI schema, regenerate the client with `make generate-api-client` before running E2E tests.

AO tests own the AO persistence and HTTP adapter boundary. EP persistence, migrations,
and worker behavior are tested in the standalone execution-plane repository. A
cross-service PostgreSQL recovery and real-cluster acceptance run remains a release
gate; the AO unit/integration suite is not evidence of the production isolation
boundary.

### Syntara Test SDK

Reusable pytest fixtures for integration and E2E tests live in `test-sdk/`. The package is a pytest plugin (`pytest11` entry point), so fixtures are available automatically once installed — no `conftest.py` imports needed.

**Integration fixtures** (from `orchestrator_test_sdk.app.*`):

| Fixture | What it provides |
|---|---|
| `test_db_engine` / `test_db_session` | PostgreSQL testcontainer + per-test session |
| `test_cache` | Redis testcontainer |
| `session_app` / `base_client` / `auth_client` | FastAPI ASGI test clients |
| `jwt_client` / `jwt_access_token` | Real JWT authentication |
| `test_user` / `user_factory` / `admin_user` | User model fixtures |
| `test_group` / `group_with_members` | Group model fixtures |
| `test_workflow` / `test_execution` | Workflow model fixtures |
| `temporal_env` / `temporal_worker` | Temporal time-skipping environment |
| `mock_openrouter_llm` / `mock_websocket` | Mock infrastructure |
| `credential_factory` / `integration_factory` | DB-backed factory helpers |

**Local shared fixtures** (import directly — not from the SDK):

| Module | What it provides |
|---|---|
| `tests.fixtures.settings` | `FakeSettingsCache`, `override_settings`, `override_runtime_settings`, `fast_retry_settings` |
| `tests.fixtures.files` | `generate_large_file`, `get_fixtures_dir` (sample files in `tests/fixtures/files/`) |
| `tests.fixtures.encryption` | `OLD_KEY`, `NEW_KEY`, `WRONG_KEY`, `ZEROS_KEY` constants |
| `tests.fixtures.tls` | `generate_self_signed_cert`, `generate_server_cert`, `generate_crl` |
| `tests.fixtures.temporal` | `CompleteAsyncError` alias |
| `tests.integration.helpers.workflow` | `WorkflowFactory`, `ActivitiesFactory` (DB-backed) |
| `tests.integration.helpers.approval` | `ApprovalsFactory` (DB-backed) |
| `tests.unit.fixtures.approval` | `create_test_approval_request`, `create_approved_approval_request` |
| `tests.unit.fixtures.mock_mcp_provider` | `MockMCPProvider` |

**E2E fixtures** (from `orchestrator_test_sdk.e2e.*` — module-scoped, auto-cleanup):

| Fixture | What it creates |
|---|---|
| `create_user` | Local user → `(user_id, username, password)` |
| `create_group` | Group → `(group_id, name)` |
| `create_project` | Project → `(project_id, name)` |
| `create_project_role` | Project-scoped role → role name |
| `assign_project_role_to_user` / `_to_group` | Project role assignment → assignment id |
| `create_role` | System-scoped role → role name |
| `assign_system_role` | System role assignment → assignment id |
| `create_policy` | Deny policy → policy name |
| `create_credential` | HTTP Bearer Token credential → `(id, name, dict, secret)` |
| `create_workflow` | Minimal workflow → `(workflow_id, name)` |
| `identity_provider_factory` | OIDC identity provider → provider object |

**Installing in another repository**:

Both `syntara-api-client` (the generated API client) and `orchestrator-test-sdk` live in this repo and can be installed directly from git using pip's subdirectory syntax:

```toml
# pyproject.toml — uv / pip
dependencies = [
    "syntara-api-client @ git+https://github.com/syntara-orchestration/syntara.git#subdirectory=backend/src/api_client",
    "orchestrator-test-sdk @ git+https://github.com/syntara-orchestration/syntara.git#subdirectory=backend/test-sdk",
]
```

Or one-off installs:

```bash
pip install "git+https://github.com/syntara-orchestration/syntara.git#subdirectory=backend/src/api_client"
pip install "git+https://github.com/syntara-orchestration/syntara.git#subdirectory=backend/test-sdk"
```

To pin to a specific commit or branch, append `@<ref>` before `#subdirectory`:

```
git+https://github.com/syntara-orchestration/syntara.git@main#subdirectory=backend/test-sdk
```

### Code Quality

This project enforces strict code quality standards. All formatting tools are pinned in `.pre-commit-config.yaml`, which is the single source of truth for tool versions. See [Formatting Standards](docs/standards/formatting.md) for details.

```bash
# Format code (modifies files)
make format

# Verify linting, formatting, and types (may update generated files on first run)
make lint

# Run only type checking
make typecheck
```

**Type checking is mandatory** — all code must pass mypy in strict mode.

**Expected workflow:** `make format` then `make lint`. If lint fails due to generated file drift (OpenAPI spec, API client), run `make lint` again to confirm convergence.

### Commit Message Format

This project requires commit messages to follow the [Conventional Commits](https://www.conventionalcommits.org/) specification. Examples:

```
feat: add user authentication system
fix: resolve database connection timeout
docs: update API documentation
refactor: simplify error handling logic
```

### Development Server

```bash
# Start development server (auto-reload enabled)
make dev
```

### Project Configuration

- **Dependencies**: Managed with `uv` (see `pyproject.toml`)
- **Code formatting**: Ruff
- **Type checking**: MyPy with strict configuration
- **Testing**: Pytest with coverage reporting

### Troubleshooting

**Dependencies not found?**
```bash
make install
```

**Server won't start?**
```bash
make check-deps
```

**Need to clean everything?**
```bash
make clean
make install
```

For more information, run `make help` to see all available commands.

## Telemetry

Telemetry is always enabled and collects workflow execution metrics for product improvement. No PII or credentials are collected.

### Collected Data

**Workflow execution events:**

- `workflow_execution_id` -- unique execution identifier (UUID v4)
- `status` -- final execution status (completed, failed, cancelled)
- `duration_ms` -- execution duration in milliseconds
- `activity_count` -- total number of activities executed
- `error_count` -- number of activities that failed
- `error_type` -- categorized error type (if failed)

**Activity execution events:**

- `workflow_execution_id` -- parent workflow execution identifier
- `activity_type` -- type of activity (task, parallel, sequence, condition, loop, converge, approval)
- `activity_hash` -- SHA-256 hash of the activity definition (anonymized)
- `status` -- execution outcome (completed, failed, skipped, cancelled)
- `duration_ms` -- activity duration in milliseconds
- `action_type` -- action type for task activities
- `inbound_activities` -- hashes of preceding activities in the execution graph
- `outbound_activities` -- hashes of following activities in the execution graph
- `error_type` -- categorized error type (if failed)

**API call events:**

- `endpoint` -- request path
- `http_method` -- HTTP request method
- `status_code` -- HTTP response status code
- `response_time_ms` -- response time in milliseconds
- `request_payload_size` -- request body size in bytes

### Configuration

Telemetry is configured via environment variables:

- `APP_SEGMENT_WRITE_KEY` -- Segment.com write key for event transmission
- `APP_SEGMENT_ENDPOINT` -- Segment.com endpoint URL

## Observability & Metrics

Syntara exposes two metrics surfaces: a Prometheus-compatible scrape endpoint for production monitoring, and an internal JSON API for ad-hoc performance testing.

### `GET /metrics` — Prometheus / OpenMetrics

A standard Prometheus text-exposition endpoint. Point any Prometheus-compatible scraper at it to collect counters, histograms, and gauges covering request traffic, LLM calls, workflow execution, cache performance, database queries, and more.

Metrics are **per-instance and in-memory** — each service instance maintains its own counters and histograms, and they reset to zero on restart. A Prometheus-compatible scraper should poll this endpoint at a regular interval to capture data before it is lost.

**Enabled by default.** Disable via environment variable:

```bash
APP_METRICS_OPENMETRICS_ENABLED=false   # returns 404 when disabled
```

**Example scrape:**

```bash
curl http://localhost:8000/metrics
```

### `/_internal/metrics/*` — Performance-Testing JSON API

A set of hidden JSON endpoints for querying raw, in-memory metric records during performance-testing or debugging sessions. These routes are **not** listed in `/api_docs/v1/docs` or `/api_docs/v1/openapi.json`.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/_internal/metrics/summary` | GET | Totals, retention window, record counts by type |
| `/_internal/metrics/records` | GET | Paginated raw metrics using the original metric types |
| `/_internal/metrics/kafka_records` | GET | Paginated raw metrics including Kafka observations (filterable by type, category, labels) |
| `/_internal/metrics/kpis` | GET | Full KPI dashboard with percentiles, rates, and distributions per component |
| `/_internal/metrics/kpis/{component}` | GET | KPI summary for a single component (e.g. `llm`, `database`, `api_service`) |
| `/_internal/metrics/reset` | POST | Clear the in-memory store and counters |

**Disabled by default.** Enable at runtime through the Settings API — no restart required:

```bash
# Enable via the Settings API (requires setting:write permission)
curl -X PATCH http://localhost:8000/api/v1/settings/metrics.perf_test_mode \
  -H "Content-Type: application/json" \
  -d '{"value": true}'
```

When the setting is toggled back to `false`, the in-memory store is automatically flushed.

## Code Quality

Code quality and coverage are tracked via SonarCloud. SonarCloud analysis runs automatically on all PRs with coverage reports from unit, CLI, and integration test suites.

## Further reading

- 📖 **[Developer Getting Started Guide](docs/developer-getting-started.md)** - Architecture deep dive with examples
- 📖 **[Development with Worktrees Guide](docs/development-with-worktrees.md)** - Parallel development setup
- 📖 **[Architecture Decision Records](docs/decision-records.md)** - Design rationale and decisions
- [Worker placement and local supervision](docs/eventstreams.md#worker-placement-and-ordering) - Provider contracts and worker composition boundary
