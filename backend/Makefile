# Syntara Development Makefile
# Local makefile (optional).
-include Makefile.local


.PHONY: help
help: ## Show this help message
	@echo "Available targets:"
	@grep -E '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'


# Container runtime detection
# ========================================================
# Use podman-compose for container orchestration (via uv)
# Support multiple project instances via PODMAN_PROJECT environment variable
PODMAN_PROJECT ?= syntara
POSTGRES_IMAGE ?= quay.io/sclorg/postgresql-15-c9s
REDIS_IMAGE ?= mirror.gcr.io/library/redis:6
APP_IMAGE ?= localhost/syntara:latest
EP_IMAGE ?= localhost/execution-plane:latest
EP_REPOSITORY ?= ../../syntara-execution-plane
EP_BUILD_CONTEXT ?= $(abspath $(EP_REPOSITORY))
EP_DB_MIGRATOR_PASSWORD ?= ep-migrator
EP_DB_RUNTIME_PASSWORD ?= ep-runtime
EP_DATABASE_MIGRATOR_URL ?= postgresql+asyncpg://execution_plane_migrator:$(EP_DB_MIGRATOR_PASSWORD)@localhost:$${APP_DB_PORT:-5432}/execution_plane
EP_DATABASE_RUNTIME_URL ?= postgresql+asyncpg://execution_plane_runtime:$(EP_DB_RUNTIME_PASSWORD)@localhost:$${APP_DB_PORT:-5432}/execution_plane
APP_UI_IMAGE ?= quay.io/ansible/syntara-ui
APP_UI_VERSION ?= latest
XFAIL_ARGS := $(if $(SYNTARA_XFAIL_SOURCE),--xfail-from-url $(SYNTARA_XFAIL_SOURCE)backend.md,)
ifeq ($(shell uname -s),Darwin)
# macOS: try podman machine inspect first (works for any machine name),
# then the standard symlink, then Homebrew's common location
PODMAN_SOCK ?= $(or \
	$(wildcard $(HOME)/.local/share/containers/podman/machine/podman.sock),\
	$(shell podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}' 2>/dev/null),\
	$(wildcard /var/run/podman/podman.sock)\
)
SED_INPLACE := sed -i ''
else
# Linux
PODMAN_SOCK ?= /run/user/$(shell id -u)/podman/podman.sock
SED_INPLACE := sed -i
endif
COMPOSE_CMD ?= uv run podman-compose
COMPOSE_ARGS ?= -p $(PODMAN_PROJECT) -f ../podman-compose.yml
COMPOSE_FINAL_CMD := $(COMPOSE_CMD) $(COMPOSE_ARGS)

# `make services-run` starts every service podman-compose.yml enables without a
# profile or with SERVICES_RUN_PROFILES, except SERVICES_RUN_EXCLUDE (the API and
# UI, which `make dev` runs locally). The list is read from the compose file when
# the target runs, so adding a service there needs no change here. The same list
# is passed to tools/wait_for_services.py, which waits until each one is healthy.
# The Kafka eventstream consumer is started with the eventstream profile but is
# excluded from the readiness wait because it exits normally when disabled.
SERVICES_RUN_PROFILES := mcp-scenarios execution-plane
SERVICES_RUN_EXCLUDE := syntara syntara-ui execution-plane-db-init execution-plane-migrate
SERVICES_WAIT_TIMEOUT ?= 300
WAIT_FOR_SERVICES ?= uv run python tools/wait_for_services.py

# S2S mTLS configuration for local development
S2S_TLS_VARS = \
	APP_S2S_TLS_ENABLED=true \
	APP_S2S_TLS_CA_CERT_PATH=.secrets/certs/ca.pem \
	APP_S2S_TLS_CN_ALLOWLIST='["backend.ao.svc","worker.ao.svc","background-worker.ao.svc","temporal.ao.svc","execution-plane.ao.svc"]'
WORKER_BASE_URL = https://localhost:8000/api/v1


# UV environment setup
# ========================================================

.PHONY: install
install: _deps-install-dev _deps-install-pre-commit _check-libmagic ## Complete setup from scratch
	@echo ""
	@echo "🎉 Syntara setup complete!"
	@echo ""
	@echo "Ready to use:"
	@echo "  make help    # Show all available commands"

# Utilities
.PHONY: check-deps
check-deps: _check-dependency-binaries _ensure-secrets ## Check if all dependencies are available

_deps-install-dev: _check-uv
	@echo "📦 Installing development dependencies with uv..."
	uv sync --extra dev
	@echo "✅ Development dependencies installed successfully"

.PHONY: install-integration
install-integration: _deps-install-dev ## Install integration test dependencies
	@echo "📦 Installing integration dependencies with uv..."
	uv sync --extra dev --extra integration
	@echo "✅ Integration dependencies installed successfully"

_deps-install-pre-commit:
	@echo "🪝 Installing pre-commit hooks..."
	uv run pre-commit install --hook-type commit-msg
	@echo "✅ Pre-commit hooks installed successfully"
	@echo "  To bypass hooks: git commit --no-verify"
	@echo "  To update hooks: make update-hooks"

_check-uv:
	@if ! command -v uv >/dev/null 2>&1; then \
		echo "❌ uv not found. Please install uv first: https://github.com/astral-sh/uv"; \
		exit 1; \
	fi

# python-magic is a thin wrapper around the libmagic C library, which uv
# cannot install. Fail early with install hints instead of crashing at API startup.
# Skips when python-magic itself is not installed; _check-dependency-binaries and
# `make install` report that case.
.PHONY: _check-libmagic
_check-libmagic: _check-uv
	@if ! uv run --no-sync python -c "import importlib.util as u; u.find_spec('magic') is None or __import__('magic')" >/dev/null 2>&1; then \
		echo "❌ libmagic not found (required by python-magic for file type detection)."; \
		echo "   Install it, then re-run this command:"; \
		echo "     macOS:         brew install libmagic"; \
		echo "     Fedora/RHEL:   sudo dnf install file-libs"; \
		echo "     Debian/Ubuntu: sudo apt install libmagic1"; \
		echo "     Windows:       see docs/windows-setup-guide.md"; \
		exit 1; \
	fi

_check-dependency-binaries: _check-uv _check-libmagic
	@if ! uv run python -c "import src" 2>/dev/null; then \
		echo "❌ syntara package not installed. Run 'make install' first"; \
		exit 1; \
	fi


# Testing targets
# ========================================================

# run-tests: run pytest with testcontainers (Podman or Docker).
# Usage: $(call run-tests,<pytest-args>)
define run-tests
@PODMAN_SOCK="$(PODMAN_SOCK)" POSTGRES_IMAGE="$(POSTGRES_IMAGE)" REDIS_IMAGE="$(REDIS_IMAGE)" \
	APP_JWT_PRIVATE_KEY_PATH=.secrets/jwt-primary.pem \
	./tools/scripts/run-with-testcontainers.sh --label "🧪 Running tests" -- \
	uv run --no-sync pytest $(XFAIL_ARGS) $(1)
endef


.PHONY: test
test: test-unit ## Alias to unit tests

.PHONY: test-unit
test-unit: check-deps ## Run unit tests only
	$(call run-tests,tests/unit/ -v -n auto)

.PHONY: test-api-compliance
test-api-compliance: check-deps ## Run API compliance tests
	@echo "🔍 Running API compliance tests..."
	$(call run-tests,tests/unit/api/compliance/ -v -n auto)

.PHONY: test-cli
test-cli: check-deps ## Run CLI package tests only
	$(call run-tests,tests/cli/ -v -n auto)

.PHONY: test-integration
test-integration: check-deps ## Run integration tests
	$(call run-tests,tests/integration/ -v -n auto -m "not mcp")

.PHONY: test-e2e-mcp
test-e2e-mcp: check-deps ## Run MCP E2E tests only
ifndef APP_BASE_URL
	$(call _e2e-run,tests/ -v -m "mcp")
else
	@echo "🧪 Running MCP tests..."
	uv run --no-sync pytest $(XFAIL_ARGS) tests/ -v -m "mcp"
endif

.PHONY: test-performance
test-performance: check-deps ## Run performance tests only (excluded from default test runs)
ifndef APP_BASE_URL
	$(call _e2e-run,tests/performance/ -v --run-performance)
else
	@echo "🧪 Running performance tests..."
	uv run --no-sync pytest $(XFAIL_ARGS) tests/performance/ -v --run-performance
endif


# Coverage targets - separate and combined
# ========================================================

.PHONY: test-unit-coverage
test-unit-coverage: check-deps ## Run unit tests with coverage report
	@echo "📊 Running unit tests with coverage..."
	$(call run-tests,tests/unit/ -v -n auto --cov=src --cov-report=html:htmlcov-unit --cov-report=term --cov-config=pyproject.toml --cov-fail-under=85 --junitxml=pytest-results-unit.xml)
	@echo "✅ Unit test coverage report: htmlcov-unit/index.html"

.PHONY: test-cli-coverage
test-cli-coverage: check-deps ## Run CLI tests with coverage report
	@echo "📊 Running CLI tests with coverage..."
	$(call run-tests,tests/cli/ -v -n auto --cov=src --cov-report=html:htmlcov-cli --cov-report=term --cov-config=pyproject.toml --cov-fail-under=0 --junitxml=pytest-results-cli.xml)
	@echo "✅ CLI test coverage report: htmlcov-cli/index.html"

.PHONY: test-integration-coverage
test-integration-coverage: check-deps ## Run integration tests with coverage report
	@echo "📊 Running integration tests with coverage..."
	$(call run-tests,tests/integration/ -v -n auto -m "not mcp" --cov=src --cov-report=html:htmlcov-integration --cov-report=term --cov-config=pyproject.toml --cov-fail-under=0 --junitxml=pytest-results-integration.xml)
	@echo "✅ Integration test coverage report: htmlcov-integration/index.html"

.PHONY: test-coverage
test-coverage: check-deps ## Run tests with combined coverage report (XML for CI)
	$(call run-tests,tests/ -n auto -m "not mcp" --cov=src --cov-report=xml --cov-report=term --cov-config=pyproject.toml --junitxml=pytest-results.xml)

.PHONY: test-coverage-report
test-coverage-report: check-deps ## Run tests with combined coverage report (HTML)
	$(call run-tests,tests/ -n auto -m "not mcp" --cov=src --cov-report=html --cov-report=term --cov-config=pyproject.toml --junitxml=pytest-results.xml)

.PHONY: test-fast
test-fast: check-deps ## Run tests with fail-fast and short traceback
	$(call run-tests,tests/ -x --tb=short)

.PHONY: test-all
test-all: check-deps ## Run all tests (unit + integration; E2E runs separately via test-e2e)
	# E2E tests require a full running stack (API, Temporal, MCP server) and are
	# run by the dedicated `test-e2e` target; ignore them here so this target can
	# run against the testcontainers-only environment.
	$(call run-tests,tests/ -v -n auto -m "not mcp" --ignore=tests/e2e --cov=src --cov-config=pyproject.toml)

# _e2e-run: shared infrastructure setup for all e2e targets.
# Starts mock Segment, database, Temporal, and the API server,
# then runs the pytest command passed as $(1).
# Usage: $(call _e2e-run,<pytest-args>)
define _e2e-run
@COMPOSE_CMD="$(COMPOSE_FINAL_CMD)" \
	./tools/scripts/e2e-run.sh $(XFAIL_ARGS) $(1)
endef

# Default to empty so it runs all tests if not provided
E2E_TARGET ?=
E2E_ARGS :=
# Set to 1 to run the e2e suite against a live Execution Plane (see test-e2e-ep).
# The operator always deploys the EP, so this does not turn anything on in the
# product: it brings up the EP compose services and a kind dispatch target, which
# is what the EP-backed e2e tests need in order to run instead of skip.
E2E_EP ?=
export E2E_EP

.PHONY: test-e2e-ep
test-e2e-ep: ## Run E2E tests against a live Execution Plane (needs kind + the syntara-execution-plane checkout)
	@E2E_EP=1 $(MAKE) test-e2e

.PHONY: test-e2e
test-e2e: check-deps ## Run E2E tests (Usage: make test-e2e [E2E_TARGET=path] [PHASE=pr-check | EXCLUDE=pr-check])
	$(eval E2E_ARGS := $(if $(PHASE),--test-phase=$(PHASE),$(if $(EXCLUDE),--exclude-test-phase=$(EXCLUDE),)))
ifndef APP_BASE_URL
	$(call _e2e-run,tests/e2e/$(E2E_TARGET) -v -m "not global_revocation" $(E2E_ARGS))
else
	@echo "🧪 Running E2E tests $(if $(PHASE),for phase $(PHASE),$(if $(EXCLUDE),excluding phase $(EXCLUDE),))..."
	uv run --no-sync pytest $(XFAIL_ARGS) tests/e2e/$(E2E_TARGET) -v -m "not global_revocation" $(E2E_ARGS)
endif

.PHONY: test-e2e-global-revocation
test-e2e-global-revocation: check-deps ## Run global revocation E2E tests in an isolated session
ifndef APP_BASE_URL
	$(call _e2e-run,tests/e2e/ -v -m global_revocation)
else
	@echo "🧪 Running global revocation E2E tests..."
	uv run --no-sync pytest $(XFAIL_ARGS) tests/e2e/ -v -m global_revocation; \
	exitcode=$$?; \
	if [ $$exitcode -eq 5 ]; then echo "⚠️  No global revocation tests found — all migrated downstream"; exit 0; fi; \
	exit $$exitcode
endif

# Compatibility aliases for common workflows
.PHONY: test-e2e-pr-check
test-e2e-pr-check: ## Run critical E2E tests for PR checks (alias for: make test-e2e PHASE=pr-check)
	@$(MAKE) test-e2e PHASE=pr-check

.PHONY: test-e2e-exclude-pr-check
test-e2e-exclude-pr-check: ## Run E2E tests excluding PR checks (alias for: make test-e2e EXCLUDE=pr-check)
	@$(MAKE) test-e2e EXCLUDE=pr-check

.PHONY: test-e2e-telemetry
test-e2e-telemetry: check-deps ## Run telemetry E2E tests only
ifndef APP_BASE_URL
	$(call _e2e-run,tests/e2e/telemetry/ -v -n auto --dist loadscope --ignore=tests/e2e/telemetry/test_performance_and_resilience.py && APP_BASE_URL=$${APP_BASE_URL:-http://localhost:8000} uv run --no-sync pytest $(XFAIL_ARGS) tests/e2e/telemetry/test_performance_and_resilience.py -v)
else
	@echo "🧪 Running telemetry E2E tests..."
	uv run --no-sync pytest $(XFAIL_ARGS) tests/e2e/telemetry/ -v -n auto --dist loadscope --ignore=tests/e2e/telemetry/test_performance_and_resilience.py && \
	uv run --no-sync pytest $(XFAIL_ARGS) tests/e2e/telemetry/test_performance_and_resilience.py -v
endif

# Development workflow
# ========================================================

.PHONY: db-seed
db-seed: check-deps ## Run all required database seeders
	@echo "🌱 Seeding database..."
	@uv run python -m syntara.seed
	@echo "✅ Seeding complete"

.PHONY: admin-password
admin-password: check-deps _ensure-secrets ## Sync bootstrap admin password from .secrets/admin-password
	@echo "🔐 Syncing bootstrap admin password..."
	@APP_ADMIN_PASSWORD_PATH=.secrets/admin-password uv run python tools/set_admin_password.py < .secrets/admin-password
	@echo "✅ Bootstrap admin password synced"

.PHONY: db-seed-all
db-seed-all: check-deps ## Run all database seeders including dev samples
	@echo "🌱 Seeding database (including samples)..."
	@uv run python -m syntara.seed --all
	@echo "✅ Seeding complete"

.PHONY: dev
dev: check-deps _ensure-secrets _ensure-certs ## Run development server with auto-reload
	@echo "🔄 Running database migrations and seed data..."
	@APP_ADMIN_PASSWORD_PATH=.secrets/admin-password uv run alembic upgrade head
	@$(MAKE) ep-migrate
	@$(MAKE) db-seed
	@$(MAKE) admin-password
	@echo "✅ Migrations and seeding complete"
	@echo "🪣 Ensuring S3 bucket exists on moto..."
	@uv run python -c "\
	import boto3; \
	c = boto3.client('s3', \
	    endpoint_url='$${APP_S3_ENDPOINT_URL:-http://localhost:5555}', \
	    aws_access_key_id='$${APP_S3_ACCESS_KEY_ID:-testing}', \
	    aws_secret_access_key='$${APP_S3_SECRET_ACCESS_KEY:-testing}', \
	    region_name='$${APP_S3_REGION:-us-east-1}'); \
	c.create_bucket(Bucket='$${APP_S3_BUCKET_NAME:-orchestrator-files}'); \
	print('  ✅ Bucket ready') \
	" 2>.s3-bucket-setup.err || { echo "  ⚠️  S3 not available — file uploads will be disabled"; cat .s3-bucket-setup.err | head -5; }
	@rm -f .s3-bucket-setup.err
	@echo "🚀 Starting Syntara API server..."
	@echo "📍 API URL: https://localhost:8000"
	@echo "📍 API Docs: https://localhost:8000/docs"
	@echo "Press Ctrl+C to stop"
	@echo ""
	APP_JWT_PRIVATE_KEY_PATH=.secrets/jwt-primary.pem \
	APP_JWT_BACKUP_KEYS='[{"key_id":"orchestrator-backup","key_path":".secrets/jwt-backup.pem"}]' \
	APP_SECRET_ENCRYPTION_KEY_PATH=.secrets/encryption-key \
	$(S2S_TLS_VARS) \
	APP_S2S_TLS_CERT_PATH=.secrets/certs/backend.crt \
	APP_S2S_TLS_KEY_PATH=.secrets/certs/backend.key \
	APP_S3_ENDPOINT_URL=$${APP_S3_ENDPOINT_URL:-http://localhost:5555} \
	APP_S3_BUCKET_NAME=$${APP_S3_BUCKET_NAME:-orchestrator-files} \
	APP_S3_REGION=$${APP_S3_REGION:-us-east-1} \
	APP_S3_ACCESS_KEY_ID=$${APP_S3_ACCESS_KEY_ID:-testing} \
	APP_S3_SECRET_ACCESS_KEY=$${APP_S3_SECRET_ACCESS_KEY:-testing} \
	APP_S3_VERIFY_SSL=$${APP_S3_VERIFY_SSL:-false} \
	APP_S3_USE_PATH_STYLE=$${APP_S3_USE_PATH_STYLE:-true} \
	uv run python -m syntara.api.main

.PHONY: worker-run
worker-run: check-deps _ensure-secrets _ensure-certs ## Run Temporal workflow worker
	@echo "🔄 Starting Temporal workflow worker..."
	@echo "📍 Temporal UI: http://localhost:8081"
	APP_JWT_PRIVATE_KEY_PATH=.secrets/jwt-primary.pem \
	APP_SECRET_ENCRYPTION_KEY_PATH=.secrets/encryption-key \
	$(S2S_TLS_VARS) \
	APP_S2S_TLS_CERT_PATH=.secrets/certs/worker.crt \
	APP_S2S_TLS_KEY_PATH=.secrets/certs/worker.key \
	APP_WORKFLOW_BASE_URL=$(WORKER_BASE_URL) \
	APP_AGENT_ORCHESTRATOR_BASE_URL=$(WORKER_BASE_URL) \
	APP_APPROVALS_API_BASE_URL=$(WORKER_BASE_URL) \
	APP_TOOL_MANAGER_BASE_URL=$(WORKER_BASE_URL) \
	uv run python -m syntara.workflow_runtime.workers.worker

.PHONY: background-worker-run
background-worker-run: check-deps _ensure-secrets _ensure-certs ## Run Temporal workflow background worker
	@echo "🔄 Starting Temporal workflow background worker..."
	@echo "📍 Temporal UI: http://localhost:8081"
	APP_JWT_PRIVATE_KEY_PATH=.secrets/jwt-primary.pem \
	APP_SECRET_ENCRYPTION_KEY_PATH=.secrets/encryption-key \
	$(S2S_TLS_VARS) \
	APP_S2S_TLS_CERT_PATH=.secrets/certs/background-worker.crt \
	APP_S2S_TLS_KEY_PATH=.secrets/certs/background-worker.key \
	APP_WORKFLOW_BASE_URL=$(WORKER_BASE_URL) \
	APP_AGENT_ORCHESTRATOR_BASE_URL=$(WORKER_BASE_URL) \
	APP_APPROVALS_API_BASE_URL=$(WORKER_BASE_URL) \
	APP_TOOL_MANAGER_BASE_URL=$(WORKER_BASE_URL) \
	uv run python -m syntara.workflow_runtime.workers.background_worker

.PHONY: eventstream-consumer-run
eventstream-consumer-run: check-deps _ensure-secrets _ensure-certs ## Run the event-stream (Kafka) consumer
	@echo "🔄 Starting event-stream consumer..."
	@echo "📍 Set APP_EVENTSTREAM_ENABLED=true first; configure Kafka through Integration and runtime Credential resources"
	APP_JWT_PRIVATE_KEY_PATH=.secrets/jwt-primary.pem \
	APP_SECRET_ENCRYPTION_KEY_PATH=.secrets/encryption-key \
	$(S2S_TLS_VARS) \
	APP_S2S_TLS_CERT_PATH=.secrets/certs/worker.crt \
	APP_S2S_TLS_KEY_PATH=.secrets/certs/worker.key \
	uv run python -m syntara.eventstreams.consumer_entrypoint

# Execution Plane worker
# ========================================================

.PHONY: ep-migrate
ep-migrate: check-deps ## Apply execution_plane schema migrations (separate from main Syntara migrations)
	@echo "🔄 Running execution_plane migrations..."
	@$(COMPOSE_FINAL_CMD) --profile execution-plane up execution-plane-db-init
	@cd $(EP_REPOSITORY) && \
		DATABASE_URL="$${EP_DATABASE_MIGRATOR_URL:-$(EP_DATABASE_MIGRATOR_URL)}" \
		EP_CREDENTIAL_ENCRYPTION_KEY_PATH="$(abspath .secrets/ep-credential-encryption-key)" \
		uv run alembic upgrade head
	@echo "✅ execution_plane migrations complete"

.PHONY: ep-api-run ep-worker-run
ep-api-run: check-deps _ensure-secrets ## Run the standalone Execution Plane API from its own checkout
	@echo "🔄 Starting Execution Plane API on port 8001..."
	@cd $(EP_REPOSITORY) && \
		EP_DATABASE_URL="$${EP_DATABASE_URL:-$(EP_DATABASE_RUNTIME_URL)}" \
		EP_AO_JWT_PUBLIC_KEY_PATH="$(abspath .secrets/jwt-primary.pub)" \
		EP_AO_JWT_ISSUER="$${EP_AO_JWT_ISSUER:-https://0.0.0.0:8000}" \
		EP_CREDENTIAL_ENCRYPTION_KEY_PATH="$(abspath .secrets/ep-credential-encryption-key)" \
		EP_API_TLS_CERT_PATH="$(abspath .secrets/certs/execution-plane.crt)" \
		EP_API_TLS_KEY_PATH="$(abspath .secrets/certs/execution-plane.key)" \
		EP_API_TLS_CLIENT_CA_PATH="$(abspath .secrets/certs/ca.pem)" \
		uv run execution-plane-api

ep-worker-run: check-deps _ensure-secrets _ensure-certs ## Run the standalone Execution Plane worker in the foreground
	@echo "🔄 Starting Execution Plane worker..."
	@cd $(EP_REPOSITORY) && \
		EP_DATABASE_URL="$${EP_DATABASE_URL:-$(EP_DATABASE_RUNTIME_URL)}" \
		EP_CREDENTIAL_ENCRYPTION_KEY_PATH="$(abspath .secrets/ep-credential-encryption-key)" \
		EP_COMPLETION_CALLBACK_URL="$${EP_COMPLETION_CALLBACK_URL:-https://localhost:8000/api/execution_plane/v1/commands}" \
		EP_NODE_STARTUP_SECONDS="$${EP_NODE_STARTUP_SECONDS:-120}" \
		EP_NODE_GRACE_SECONDS="$${EP_NODE_GRACE_SECONDS:-30}" \
		EP_WORKLOAD_ALLOWED_EGRESS_CIDRS="$${EP_WORKLOAD_ALLOWED_EGRESS_CIDRS:-[]}" \
		EP_WORKLOAD_FORBIDDEN_EGRESS_CIDRS="$${EP_WORKLOAD_FORBIDDEN_EGRESS_CIDRS:-[]}" \
		EP_CALLBACK_CA_CERT_PATH="$(abspath .secrets/certs/ca.pem)" \
		EP_CALLBACK_CERT_PATH="$(abspath .secrets/certs/execution-plane.crt)" \
		EP_CALLBACK_KEY_PATH="$(abspath .secrets/certs/execution-plane.key)" \
		uv run python -m execution_plane.worker

# Database
# ========================================================
.PHONY: db-run
db-run: ## Start PostgreSQL database container (foreground, Ctrl+C to stop)
	@echo "🚀 Starting PostgreSQL database..."
	@echo "📍 Connection: postgresql://admin:admin@localhost:$${APP_DB_PORT:-5432}/syntara_api"
	@echo "Press Ctrl+C to stop"
	@echo ""
	$(COMPOSE_FINAL_CMD) up database

.PHONY: db-clean
db-clean: ## Stop database and remove all data (destructive)
	@echo "🧹 Stopping database and removing data..."
	@echo "⚠️  WARNING: This will delete all database data!"
	$(COMPOSE_FINAL_CMD) down -v
	@echo "✅ Database stopped and data purged"

.PHONY: cache-run
cache-run: ## Start cache container (foreground, Ctrl+C to stop)
	@echo "🚀 Starting cache server..."
	@echo "📍 Connection: cache://localhost:$${APP_CACHE_PORT:-6379}"
	@echo "Press Ctrl+C to stop"
	@echo ""
	$(COMPOSE_FINAL_CMD) up redis

.PHONY: cache-clean
cache-clean: ## Stop cache and remove data
	@echo "🧹 Stopping cache server..."
	$(COMPOSE_FINAL_CMD) stop redis || true
	@if podman container exists syntara_redis_1 2>/dev/null; then \
		echo "Removing redis container..."; \
		podman container rm -f syntara_redis_1; \
	fi
	@echo "✅ Cache stopped"


# Temporal
# ========================================================
.PHONY: temporal-run
temporal-run: ## Start Temporal server, UI, and worker (foreground, Ctrl+C to stop)
	@echo "🚀 Starting Temporal server, UI, and worker..."
	@echo "📍 Temporal Server: localhost:$${APP_TEMPORAL_PORT:-7233}"
	@echo "📍 Temporal UI: http://localhost:$${APP_TEMPORAL_UI_PORT:-8081}"
	@echo "Press Ctrl+C to stop"
	@echo ""
	$(COMPOSE_FINAL_CMD) up temporal temporal-ui temporal-worker

.PHONY: temporal-clean
temporal-clean: ## Stop Temporal and remove data
	@echo "🧹 Stopping Temporal server and UI..."
	$(COMPOSE_FINAL_CMD) stop temporal temporal-ui || true
	@for container in syntara_temporal_1 syntara_temporal-ui_1; do \
		if podman container exists $$container 2>/dev/null; then \
			echo "Removing $$container..."; \
			podman container rm -f $$container; \
		fi; \
	done
	@echo "✅ Temporal stopped"


.PHONY: build-images
build-images: ## Build container images for syntara, temporal-worker, and execution-plane
	@echo "🔨 Building container images..."
	@echo "📦 Building syntara image..."
	$(COMPOSE_FINAL_CMD) build syntara
	@echo "📦 Building execution-plane image from $(EP_REPOSITORY)..."
	podman build -f "$(EP_BUILD_CONTEXT)/Containerfile" -t "$(EP_IMAGE)" "$(EP_BUILD_CONTEXT)"
	@echo "✅ Container images built successfully"
	@echo "   Syntara image:         $${APP_IMAGE:-localhost/syntara:latest}"
	@echo "   Execution Plane image: $${EP_IMAGE:-localhost/execution-plane:latest}"


# Secrets management
# ========================================================
.PHONY: secrets-generate
secrets-generate: ## Generate JWT signing keys for development
	@./tools/generate_secrets.sh

.PHONY: secrets-generate-force
secrets-generate-force: ## Regenerate JWT signing keys (overwrites existing)
	@./tools/generate_secrets.sh --force

.PHONY: secrets-clean
secrets-clean: ## Remove generated secrets
	@echo "🗑️  Removing secrets..."
	@rm -rf .secrets/
	@echo "✅ Secrets removed"


# TLS certificate management
# ========================================================
.PHONY: certs-generate
certs-generate: ## Generate self-signed TLS certificates for local development
	@uv run python tools/generate_certs.py

.PHONY: certs-generate-force
certs-generate-force: ## Regenerate TLS certificates (overwrites existing)
	@uv run python tools/generate_certs.py --force

.PHONY: _ensure-certs
_ensure-certs:
	@missing=0; \
	for f in ca.pem ca.key backend.crt backend.key worker.crt worker.key \
		background-worker.crt background-worker.key temporal.crt temporal.key execution-plane.crt execution-plane.key; do \
		if [ ! -f .secrets/certs/$$f ]; then missing=1; break; fi; \
	done; \
	if [ $$missing -eq 1 ]; then \
		echo "🔐 Generating TLS certificates..."; \
		$(MAKE) certs-generate; \
	fi

.PHONY: generate-token
generate-token: _ensure-secrets ## Generate a JWT token for testing (ROLE=creator|approver|administrator|viewer KEY=primary|backup)
	@$(COMPOSE_FINAL_CMD) exec syntara -- sh -c 'uv run python tools/generate_jwt.py --json $(if $(ROLE),--role $(ROLE)) $(if $(KEY),--key $(KEY))' | jq -r .access_token

.PHONY: _ensure-secrets
_ensure-secrets:
	@if [ ! -f .secrets/jwt-primary.pem ] || [ ! -f .secrets/jwt-backup.pem ] || [ ! -f .secrets/admin-password ] || [ ! -f .secrets/encryption-key ]; then \
		echo "🔐 Generating secrets..."; \
		./tools/generate_secrets.sh; \
	fi

.PHONY: run-all
run-all: _ensure-secrets _ensure-certs ## Register the local EP cluster and start the full stack with a containerized EP worker
	@echo "🔄 Running database migrations and seed data..."
	@APP_ADMIN_PASSWORD_PATH=.secrets/admin-password uv run alembic upgrade head
	@$(MAKE) ep-migrate
	@$(MAKE) db-seed
	@$(MAKE) admin-password
	@echo "✅ Migrations and seeding complete"
	@echo "🚀 Starting all services..."
	@echo "📍 Syntara API: http://localhost:$${APP_API_PORT:-8000}"
	@echo "📍 Syntara UI: http://localhost:$${APP_UI_PORT:-8080}"
	@echo "📍 Database: postgresql://admin:admin@localhost:$${APP_DB_PORT:-5432}/syntara_api"
	@echo "📍 Cache: cache://localhost:$${APP_CACHE_PORT:-6379}"
	@echo "📍 Temporal Server: localhost:$${APP_TEMPORAL_PORT:-7233}"
	@echo "📍 Temporal UI: http://localhost:$${APP_TEMPORAL_UI_PORT:-8081}"
	@echo "📍 MCP Server: http://localhost:$${MCP_PORT:-8765}/mcp"
	@echo "Press Ctrl+C to stop"
	@echo ""
	$(COMPOSE_FINAL_CMD) --profile ui up --build --force-recreate

.PHONY: run-all-kind
run-all-kind: _ensure-secrets _ensure-certs ## Start the full stack with the EP worker attached to the external kind network
	@echo "🔄 Running database migrations and seed data..."
	@APP_ADMIN_PASSWORD_PATH=.secrets/admin-password uv run alembic upgrade head
	@$(MAKE) ep-migrate
	@$(MAKE) db-seed
	@$(MAKE) admin-password
	@echo "✅ Migrations and seeding complete"
	@echo "🚀 Starting all services with the kind network override..."
	@echo "📍 Syntara API: http://localhost:$${APP_API_PORT:-8000}"
	@echo "📍 Syntara UI: http://localhost:$${APP_UI_PORT:-8080}"
	@echo "📍 Database: postgresql://admin:admin@localhost:$${APP_DB_PORT:-5432}/syntara_api"
	@echo "📍 Cache: cache://localhost:$${APP_CACHE_PORT:-6379}"
	@echo "📍 Temporal Server: localhost:$${APP_TEMPORAL_PORT:-7233}"
	@echo "📍 Temporal UI: http://localhost:$${APP_TEMPORAL_UI_PORT:-8081}"
	@echo "📍 MCP Server: http://localhost:$${MCP_PORT:-8765}/mcp"
	@echo "Press Ctrl+C to stop"
	@echo ""
	$(COMPOSE_FINAL_CMD) --profile ui --profile execution-plane -f ../podman-compose.kind-demo.override.yml up --build --force-recreate

.PHONY: services-run
services-run: _ensure-secrets _ensure-certs ## Start supporting services and the standalone EP in background
	@echo "🚀 Starting supporting services and the standalone Execution Plane..."
	@echo "📍 Database: postgresql://admin:admin@localhost:$${APP_DB_PORT:-5432}/syntara_api"
	@echo "📍 Cache: cache://localhost:$${APP_CACHE_PORT:-6379}"
	@echo "📍 Temporal Server: localhost:$${APP_TEMPORAL_PORT:-7233}"
	@echo "📍 Temporal UI: http://localhost:$${APP_TEMPORAL_UI_PORT:-8081}"
	@echo "📍 MCP Server: http://localhost:$${MCP_PORT:-8765}/mcp"

	@profiles="$(addprefix --profile ,$(SERVICES_RUN_PROFILES) eventstream)"; \
	services="$$($(WAIT_FOR_SERVICES) --print-services --compose-file ../podman-compose.yml \
		$$profiles $(addprefix --exclude ,$(SERVICES_RUN_EXCLUDE)))" || exit 1; \
	wait_services="$$($(WAIT_FOR_SERVICES) --print-services --compose-file ../podman-compose.yml \
		$$profiles $(addprefix --exclude ,$(SERVICES_RUN_EXCLUDE) eventstream-consumer))" || exit 1; \
	echo "📦 Services: $$services"; \
	$(COMPOSE_FINAL_CMD) $$profiles up --build --force-recreate -d $$services && \
	$(WAIT_FOR_SERVICES) --project $(PODMAN_PROJECT) --timeout $(SERVICES_WAIT_TIMEOUT) $$wait_services
	@echo "✅ All services started in background and healthy"
	@echo "   Use 'make services-logs' to view logs"
	@echo "   Use 'make services-stop' to stop services"

.PHONY: services-stop
services-stop: ## Stop all services
	@echo "🛑 Stopping all services..."
	$(COMPOSE_FINAL_CMD) stop
	@echo "✅ All services stopped"

.PHONY: services-logs
services-logs: ## View logs from all services
	@echo "📋 Viewing logs from all services (project: $(PODMAN_PROJECT))..."
	@echo "   Press Ctrl+C to exit"
	@echo ""
	$(COMPOSE_FINAL_CMD) ps
	@echo ""
	@for c in $$($(COMPOSE_FINAL_CMD) ps --format '{{.Names}}'); do \
		podman logs -f "$$c" 2>&1 | sed "s/^/[$$(echo $$c | sed 's/$(PODMAN_PROJECT)_//;s/_1$$//')] /" & \
	done; wait


.PHONY: db-logs
db-logs: ## View database logs only
	@echo "📋 Viewing database logs (project: $(PODMAN_PROJECT))..."
	$(COMPOSE_FINAL_CMD) logs -f database

.PHONY: cache-logs
cache-logs: ## View cache server logs only
	@echo "📋 Viewing cache server logs (project: $(PODMAN_PROJECT))..."
	$(COMPOSE_FINAL_CMD) logs -f redis

.PHONY: temporal-logs
temporal-logs: ## View Temporal server and worker logs
	@echo "📋 Viewing Temporal server and worker logs (project: $(PODMAN_PROJECT))..."
	@for c in temporal temporal-worker; do \
		podman logs -f "$(PODMAN_PROJECT)_$${c}_1" 2>&1 | sed "s/^/[$$c] /" & \
	done; wait

.PHONY: temporal-ui-logs
temporal-ui-logs: ## View Temporal UI logs only
	@echo "📋 Viewing Temporal UI logs (project: $(PODMAN_PROJECT))..."
	$(COMPOSE_FINAL_CMD) logs -f temporal-ui

.PHONY: mcp-start
mcp-start: ## Start MCP server in background
	@echo "🚀 Starting MCP server..."
	@echo "📍 MCP Server: http://localhost:$${MCP_PORT:-8765}/mcp"
	$(COMPOSE_FINAL_CMD) up --build --force-recreate -d mcp-server
	@echo "✅ MCP server started in background"
	@echo "   Use 'make mcp-logs' to view logs"
	@echo "   Use 'make mcp-stop' to stop server"

.PHONY: mcp-stop
mcp-stop: ## Stop MCP server
	@echo "🛑 Stopping MCP server..."
	$(COMPOSE_FINAL_CMD) stop mcp-server
	@echo "✅ MCP server stopped"

.PHONY: mcp-logs
mcp-logs: ## View MCP server logs only
	@echo "📋 Viewing MCP server logs (project: $(PODMAN_PROJECT))..."
	$(COMPOSE_FINAL_CMD) logs -f mcp-server

.PHONY: mcp-scenarios-start
mcp-scenarios-start: ## Start auxiliary auth/forbidden MCP servers (used by test-e2e-mcp auth-failure tests)
	@echo "🚀 Starting MCP scenario servers..."
	@echo "📍 Auth-required MCP Server: http://localhost:$${MCP_AUTH_PORT:-8766}/mcp"
	@echo "📍 Forbidden MCP Server: http://localhost:$${MCP_FORBIDDEN_PORT:-8767}/mcp"
	$(COMPOSE_FINAL_CMD) --profile mcp-scenarios up --build --force-recreate -d mcp-server-scenarios
	@echo "✅ MCP scenario servers started in background"
	@echo "   Use 'make mcp-scenarios-logs' to view logs"
	@echo "   Use 'make mcp-scenarios-stop' to stop servers"

.PHONY: mcp-scenarios-stop
mcp-scenarios-stop: ## Stop auxiliary auth/forbidden MCP servers
	@echo "🛑 Stopping MCP scenario servers..."
	$(COMPOSE_FINAL_CMD) stop mcp-server-scenarios
	@echo "✅ MCP scenario servers stopped"

.PHONY: mcp-scenarios-logs
mcp-scenarios-logs: ## View auxiliary auth/forbidden MCP server logs only
	@echo "📋 Viewing MCP scenario server logs (project: $(PODMAN_PROJECT))..."
	$(COMPOSE_FINAL_CMD) logs -f mcp-server-scenarios

.PHONY: run-clean
run-clean: ## Stop all services and remove all data (destructive)
	@echo "🧹 Stopping all services and removing data..."
	@echo "⚠️  WARNING: This will delete all database and Temporal data!"
	$(COMPOSE_FINAL_CMD) down -v
	@echo "✅ All services stopped and data purged"

.PHONY: services-clean
services-clean: ## Stop all services and remove all data (destructive)
	@echo "🧹 Stopping all services and removing data..."
	@echo "⚠️  WARNING: This will delete all database and Temporal data!"
	$(COMPOSE_FINAL_CMD) down -v
	@echo "✅ All services stopped and data purged"


# API spec governance
# ========================================================
OPENAPI_SPEC ?= src/syntara/schemas/openapi.yaml
OPENAPI_PUBLIC_SPEC ?= src/syntara/schemas/openapi-public.yaml
OPENAPI_PUBLIC_SPEC_JSON ?= src/syntara/schemas/openapi-public.json
OPENAPI_EP_SPEC ?= src/syntara/schemas/execution_plane/openapi.yaml
OPENAPI_GENERATED_FILES = $(OPENAPI_SPEC) $(OPENAPI_PUBLIC_SPEC) $(OPENAPI_PUBLIC_SPEC_JSON) $(OPENAPI_EP_SPEC)
# GitHub Actions provides the actual pull-request base branch. Fall back to
# devel for local checks outside a pull-request context.
OPENAPI_BASE_REF ?= $(if $(GITHUB_BASE_REF),$(GITHUB_BASE_REF),devel)
VERBOSITY ?= -v

.PHONY: api-spec-validation
api-spec-validation: ## Validate syntax of OpenAPI and AsyncAPI spec files
	@echo "🔍 Validating API specifications..."
	@uv run python tools/ci/validate_api_specs.py

.PHONY: verify-test-structure
verify-test-structure: ## Verify test directory structure matches source code domains
	@uv run python tools/ci/verify_test_structure.py

.PHONY: api-spec-drift
api-spec-drift: ## Check that committed openapi.yaml matches the generated spec (VERBOSITY=-v/-vv/-vvv)
	@echo "🔍 Checking OpenAPI spec is up to date..."
	@uv run python -m tools.export_openapi 2>/dev/null | uv run python tools/ci/check_openapi_spec.py $(OPENAPI_SPEC) $(VERBOSITY)

.PHONY: api-spec-bundle
api-spec-bundle: ## Bundle all domain sub-specs into a single merged openapi.yaml (no external $refs)
	@echo "📦 Bundling OpenAPI sub-specs..."
	uv run python tools/bundle_openapi.py -o $(OPENAPI_SPEC)
	@uv run pre-commit run yamlfmt --files $(OPENAPI_SPEC) > /dev/null 2>&1 || true
	@echo "✅ Bundled spec written to $(OPENAPI_SPEC)"
	@cp $(OPENAPI_SPEC) src/cli/orchestrator_cli/openapi.yaml
	@echo "📎 Spec also copied to src/cli/orchestrator_cli/openapi.yaml"

.PHONY: api-spec-bundle-public
api-spec-bundle-public: ## Bundle public-facing spec (excludes internal endpoints)
	@echo "📦 Bundling public OpenAPI sub-specs..."
	uv run python tools/bundle_openapi.py --public -o $(OPENAPI_PUBLIC_SPEC)
	@uv run pre-commit run yamlfmt --files $(OPENAPI_PUBLIC_SPEC) > /dev/null 2>&1 || true
	uv run python tools/bundle_openapi.py --public --format json -o $(OPENAPI_PUBLIC_SPEC_JSON)
	@echo "✅ Public spec written to $(OPENAPI_PUBLIC_SPEC) and $(OPENAPI_PUBLIC_SPEC_JSON)"

.PHONY: api-spec-drift-public
api-spec-drift-public: ## Check that committed public spec matches the generated spec
	@echo "🔍 Checking public OpenAPI spec is up to date..."
	@uv run python -m tools.export_openapi --public 2>/dev/null | uv run python tools/ci/check_openapi_spec.py $(OPENAPI_PUBLIC_SPEC) $(VERBOSITY)

.PHONY: api-spec-bundle-ep
api-spec-bundle-ep: ## Generate the Execution Plane OpenAPI spec from the FastAPI router
	@echo "📦 Generating Execution Plane OpenAPI spec..."
	@uv run python -m tools.export_openapi --execution-plane -o $(OPENAPI_EP_SPEC) 2>/dev/null
	@uv run pre-commit run yamlfmt --files $(OPENAPI_EP_SPEC) > /dev/null 2>&1 || true
	@echo "✅ EP spec written to $(OPENAPI_EP_SPEC)"

.PHONY: api-spec-drift-ep
api-spec-drift-ep: ## Check that committed EP spec matches the generated spec (VERBOSITY=-v/-vv/-vvv)
	@echo "🔍 Checking Execution Plane OpenAPI spec is up to date..."
	@uv run python -m tools.export_openapi --execution-plane 2>/dev/null | uv run python tools/ci/check_openapi_spec.py $(OPENAPI_EP_SPEC) $(VERBOSITY)

.PHONY: api-spec-bundle-all
api-spec-bundle-all: api-spec-bundle api-spec-bundle-public api-spec-bundle-ep ## Bundle both full and public specs, and regenerate EP spec

.PHONY: api-spec-drift-all
api-spec-drift-all: api-spec-drift api-spec-drift-public api-spec-drift-ep ## Check all specs match implementation

.PHONY: print-openapi-generated-files
print-openapi-generated-files: ## Print the list of generated OpenAPI spec files (for CI drift checks)
	@echo $(OPENAPI_GENERATED_FILES)


# Tools
# ========================================================
.PHONY: generate-api-client
generate-api-client: ## Generate the Syntara Python API client from the OpenAPI spec
	@echo "Generating client from $(OPENAPI_SPEC)..."
	$(eval TMPDIR := $(shell mktemp -d))
	$(eval BACKEND_DIR := $(shell pwd))
	BACKEND_DIR=$(BACKEND_DIR) uv run openapi-python-client generate \
		--path $(OPENAPI_SPEC) \
		--output-path $(TMPDIR)/syntara_api_client \
		--custom-template-path tools/api_custom_templates \
		--config tools/openapi-python-client.yaml \
		--meta uv
	@rm -rf src/api_client
	@mv $(TMPDIR)/syntara_api_client src/api_client
	@rm -rf $(TMPDIR)
	@# Cleanup: remove trailing whitespace and ensure newline at EOF
	@find src/api_client -type f \( -name '*.py' -o -name '*.md' -o -name '*.toml' -o -name '*.typed' -o -name '*.txt' \) -exec $(SED_INPLACE) 's/[[:space:]]*$$//' {} +
	@find src/api_client -type f \( -name '*.py' -o -name '*.md' -o -name '*.toml' -o -name '*.typed' -o -name '*.txt' \) -exec sh -c 'test -s "$$1" && [ "$$(tail -c1 "$$1" | wc -l)" -eq 0 ] && echo >> "$$1"' _ {} \;
	@echo "Done. Client written to src/api_client/"

# Capture positional arguments for init-worktree
WORKTREE_ARGS := $(filter-out init-worktree,$(MAKECMDGOALS))

.PHONY: init-worktree
init-worktree: ## Initialize a new git worktree (usage: make init-worktree <branch> [base] [python-version])
	@# Extract positional arguments
	@ARGS=($(WORKTREE_ARGS)); \
	BRANCH_ARG="$${ARGS[0]:-$(BRANCH)}"; \
	BASE_ARG="$${ARGS[1]:-$(BASE)}"; \
	PYTHON_ARG="$${ARGS[2]:-$(PYTHON)}"; \
	\
	if [ -z "$$BRANCH_ARG" ]; then \
		echo "❌ Error: Branch name is required"; \
		echo ""; \
		echo "Usage:"; \
		echo "  make init-worktree <branch> [base] [python-version]"; \
		echo ""; \
		echo "Examples:"; \
		echo "  make init-worktree feature-auth"; \
		echo "  make init-worktree feature-auth develop"; \
		echo "  make init-worktree feature-auth devel python3.12"; \
		echo ""; \
		echo "Alternative syntax (still supported):"; \
		echo "  make init-worktree BRANCH=feature-auth BASE=develop PYTHON=python3.12"; \
		echo ""; \
		echo "See docs/development-with-worktrees.md for more information"; \
		exit 1; \
	fi; \
	\
	BASE_BRANCH="$${BASE_ARG:-devel}"; \
	PYTHON_VER="$${PYTHON_ARG:-python3.13}"; \
	\
	echo "🌿 Initializing git worktree..."; \
	echo "   Branch: $$BRANCH_ARG"; \
	echo "   Base: $$BASE_BRANCH"; \
	echo "   Python: $$PYTHON_VER"; \
	echo ""; \
	./tools/init-git-worktree.sh "$$BRANCH_ARG" "$$BASE_BRANCH" --python "$$PYTHON_VER"

# Dummy target to handle positional arguments as make targets
ifneq ($(filter init-worktree,$(MAKECMDGOALS)),)
$(WORKTREE_ARGS):
	@:
endif

# Code quality
# ========================================================
FORMAT_PATHS := src/ tools/ tests/
SDK_SRC := test-sdk/src/

.PHONY: reachability
reachability: ## Verify all standards docs are reachable from CLAUDE.md
	@echo "🔍 Checking standards reachability from CLAUDE.md..."
	uv run python tools/reachability.py --check --max-depth 3

.PHONY: sync-requirements
sync-requirements: ## Check/sync requirements.txt with uv.lock
	@echo "🔍 Syncing requirements.txt with uv.lock..."
	uv export --frozen --python=3.12 --no-dev --no-editable --no-emit-package pywin32 --no-emit-package colorama --no-emit-workspace --output-file requirements.txt
	uv run python tools/ci/split_vcs_requirements.py
	@echo "🔧 Filtering hashes to Linux x86_64/aarch64 only (for Hermeto prefetch)..."
	uv run python tools/ci/filter_requirements_hashes.py
	@echo "✅ requirements.txt is in sync"

.PHONY: format
format: ## Format code with ruff and pre-commit formatters
	@echo "🎨 Formatting code..."
	make ruff
	uv run pre-commit run trailing-whitespace --all-files
	uv run pre-commit run end-of-file-fixer --all-files
	uv run pre-commit run mixed-line-ending --all-files
	uv run pre-commit run yamlfmt --all-files
	@echo "✅ Code formatting completed"

.PHONY: ruff
ruff: ## Format code with ruff
	uv run ruff format $(FORMAT_PATHS)
	uv run ruff check $(FORMAT_PATHS) --fix
	uv run ruff format --config test-sdk/pyproject.toml $(SDK_SRC)
	uv run ruff check --config test-sdk/pyproject.toml $(SDK_SRC) --fix

.PHONY: lint
lint: ## Run linters and type checking (no file modifications)
	@echo "📝 Running ruff linter..."
	uv run ruff check $(FORMAT_PATHS)
	uv run ruff check --config test-sdk/pyproject.toml $(SDK_SRC)
	@echo "📝 Running ruff format check..."
	uv run ruff format --check $(FORMAT_PATHS)
	uv run ruff format --check --config test-sdk/pyproject.toml $(SDK_SRC)
	@echo "📝 Checking file formatting..."
	uv run python tools/ci/check_file_formatting.py
	@echo "📝 Running type checking..."
	$(MAKE) typecheck
	@echo "📝 Running pre-commit validation checks..."
	SKIP=ruff-format,trailing-whitespace,end-of-file-fixer,mixed-line-ending,pyrefly,check-api-paths uv run pre-commit run --all-files
	@echo "✅ All lint checks passed"

.PHONY: typecheck
typecheck: ## Run type checking only with mypy
	@echo "🔍 Running type checking..."
	uv run mypy --strict src/ tests/
	uv run mypy --config-file test-sdk/pyproject.toml test-sdk/src/
	@echo "✅ Type checking completed"

.PHONY: typecheck-pyrefly
typecheck-pyrefly: ## Run type checking with pyrefly (~3s, used in pre-commit)
	@echo "🔍 Running type checking (pyrefly)..."
	uv run pyrefly check
	@echo "✅ Type checking completed"

.PHONY: check-migrations
check-migrations: _ensure-secrets ## Validate migrations: conflicts, pending changes, and upgrade/downgrade (uses testcontainers)
	@PODMAN_SOCK="$(PODMAN_SOCK)" POSTGRES_IMAGE="$(POSTGRES_IMAGE)" APP_ADMIN_PASSWORD_PATH=.secrets/admin-password \
		./tools/scripts/run-with-testcontainers.sh --label "🔍 Checking migrations" -- \
		uv run python tools/ci/check_migrations.py


# Static analysis
# ========================================================
.PHONY: check-api-paths
check-api-paths: ## Check API endpoint paths use snake_case (no hyphens)
	@echo "🔍 Checking API path naming..."
	uv run python tools/ci/check_api_path_naming.py
	@echo "✅ API path naming check passed"

.PHONY: check-dead-code
check-dead-code: ## Check for dead code with vulture
	@echo "🔍 Checking for dead code..."
	uv run vulture src/syntara/
	@echo "✅ No dead code detected"

.PHONY: check-cycles
check-cycles: ## Check for new import cycles with pyan3
	@echo "🔍 Checking for import cycles..."
	uv run pyan3 --module-level --cycles \
		--exclude 'test_*.py' --exclude '*/tests/*' --exclude '*_test.py' \
		--root src src/syntara/**/*.py 2>/dev/null | \
		uv run python tools/ci/check_import_cycles.py
	@echo "✅ No new import cycles detected"

.PHONY: check-orphans
check-orphans: ## Check for unimported Python modules
	@echo "🔍 Checking for orphan modules..."
	uv run python tools/ci/check_orphan_modules.py
	@echo "✅ No new orphan modules detected"


.PHONY: check-openapi-breaking
check-openapi-breaking: ## Check OpenAPI spec for breaking changes against devel branch
	@echo "Checking OpenAPI spec for breaking changes..."
	@if ! command -v oasdiff &> /dev/null; then \
		echo "Installing oasdiff..."; \
		./scripts/openapi/install-oasdiff.sh; \
	fi
	@PR_LABELS_TEXT="$${PR_LABELS:-$${OPENAPI_PR_LABELS:-}}"; \
	if [ -n "$$PR_LABELS_TEXT" ]; then \
		uv run ./scripts/openapi/check-breaking-changes.py \
			--base $(OPENAPI_BASE_REF) \
			--head HEAD \
			--format text \
			--fallback-spec-path backend/src/syntara/schemas/openapi.yaml \
			--pr-labels "$$PR_LABELS_TEXT"; \
	else \
		uv run ./scripts/openapi/check-breaking-changes.py \
			--base $(OPENAPI_BASE_REF) \
			--head HEAD \
			--format text \
			--fallback-spec-path backend/src/syntara/schemas/openapi.yaml; \
	fi
	@echo "Checking public OpenAPI spec for breaking changes..."
	@PR_LABELS_TEXT="$${PR_LABELS:-$${OPENAPI_PR_LABELS:-}}"; \
	if [ -n "$$PR_LABELS_TEXT" ]; then \
		uv run ./scripts/openapi/check-breaking-changes.py \
			--base $(OPENAPI_BASE_REF) \
			--head HEAD \
			--format text \
			--spec-path backend/src/syntara/schemas/openapi-public.yaml \
			--fallback-spec-path backend/src/syntara/schemas/openapi-public.yaml \
			--pr-labels "$$PR_LABELS_TEXT"; \
	else \
		uv run ./scripts/openapi/check-breaking-changes.py \
			--base $(OPENAPI_BASE_REF) \
			--head HEAD \
			--format text \
			--spec-path backend/src/syntara/schemas/openapi-public.yaml \
			--fallback-spec-path backend/src/syntara/schemas/openapi-public.yaml; \
	fi
	@echo "OpenAPI breaking changes check complete"

.PHONY: check-openapi-breaking-pre-commit
check-openapi-breaking-pre-commit: ## Pre-commit: breaking changes when openapi.yaml changed vs base ref
	@BASE_REF=""; \
	if git rev-parse --verify $(OPENAPI_BASE_REF) >/dev/null 2>&1; then \
		BASE_REF="$(OPENAPI_BASE_REF)"; \
	elif git rev-parse --verify origin/$(OPENAPI_BASE_REF) >/dev/null 2>&1; then \
		BASE_REF="origin/$(OPENAPI_BASE_REF)"; \
	fi; \
	if [ -n "$$BASE_REF" ] && git diff --quiet "$$BASE_REF" -- $(OPENAPI_SPEC) $(OPENAPI_PUBLIC_SPEC) 2>/dev/null; then \
		echo "OpenAPI spec unchanged vs $$BASE_REF, skipping breaking changes check"; \
		exit 0; \
	fi; \
	if [ -z "$$BASE_REF" ]; then \
		BASE_REF="$(OPENAPI_BASE_REF)"; \
	fi; \
	$(MAKE) check-openapi-breaking OPENAPI_BASE_REF="$$BASE_REF"

.PHONY: check-openapi-contracts
check-openapi-contracts: ## Check if frontend contracts are regenerated for OpenAPI changes
	@echo "Checking if frontend contracts are up to date..."
	@uv run ./scripts/openapi/check-contract-regeneration.py \
		--changed-files-from $(OPENAPI_BASE_REF) \
		--format text

.PHONY: check-openapi
check-openapi: check-openapi-breaking check-openapi-contracts ## Run all OpenAPI checks


# Pre-commit targets
# ========================================================
.PHONY: update-hooks
update-hooks: ## Update pre-commit hooks to latest versions
	@echo "🔄 Updating pre-commit hooks..."
	uv run pre-commit autoupdate
	@echo "✅ Pre-commit hooks updated successfully"


# Clean targets
# ========================================================
.PHONY: _clean-test
_clean-test:
	@echo "🧹 Cleaning test artifacts..."
	rm -f .coverage
	rm -f pytest-results*.xml
	rm -rf htmlcov/
	rm -rf htmlcov-*/
	rm -rf .pytest_cache/
	rm -rf tests/__pycache__/
	rm -rf __pycache__/

.PHONY: clean
clean: _clean-test ## Clean up temporary files and development environment
	@echo "🧹 Cleaning up development environment..."
	find . -type f -name "*.pyc" -delete || true
	find . -type d -name "__pycache__" -exec rm -rf {} + || true
	find . -type d -name ".pytest_cache" -exec rm -rf {} + || true
	rm -rf .ruff_cache/
	rm -rf .mypy_cache/
	rm -rf dist/ build/ *.egg-info/
	@if command -v uv >/dev/null 2>&1; then \
		echo "uv clean --force"; \
		uv clean --force; \
	fi
	@echo "✅ Cleanup complete"
