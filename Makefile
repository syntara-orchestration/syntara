SHELL := /bin/bash

.PHONY: help install format lint test test-all typecheck dev gen-contracts \
       services-up services-down services-logs secrets db-migrate db-seed admin-password setup sync \
       pre-commit-install docs-serve docs-build check-language-boundaries syn qa-plan qa-run

help: ## Show available targets
	@grep -E '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

# --- Development workflow ---

install: ## Install backend, frontend, and tooling dependencies
	$(MAKE) -C backend install
	cd frontend && npm ci
	cd .github/scripts && npm ci
	npm ci --prefix packages/syn
	npm ci --prefix packages/skill-tools
	npm --prefix packages/skill-tools run build:overlay
	$(MAKE) pre-commit-install

pre-commit-install: ## Install pre-commit hooks
	uv run pre-commit install
	uv run pre-commit install --hook-type commit-msg

dev: ## Start AO and the standalone EP API/worker from their separate checkouts
	@pids=""; \
	run_backend_target() { \
		target="$$1"; \
		trap 'kill -TERM "$$child" 2>/dev/null || true; wait "$$child" 2>/dev/null || true; exit 0' INT TERM; \
		$(MAKE) -C backend "$$target" 2> >(sed -E '/^make\[[0-9]+\]: \*\*\* \[Makefile:[0-9]+: (dev|worker-run|background-worker-run|ep-api-run|ep-worker-run)\] Error (130|143)$$/d' >&2) & \
		child=$$!; \
		wait "$$child"; \
		status=$$?; \
		trap - INT TERM; \
		return "$$status"; \
	}; \
	cleanup() { \
		status=$${1:-$$?}; \
		trap - INT TERM EXIT; \
		for pid in $$pids; do kill -TERM "$$pid" 2>/dev/null || true; done; \
		wait 2>/dev/null || true; \
		exit $$status; \
	}; \
	trap 'cleanup 0' INT TERM; \
	trap cleanup EXIT; \
	$(MAKE) -C backend ep-migrate || exit $$?; \
	run_backend_target dev & pids="$$pids $$!"; \
	run_backend_target worker-run & pids="$$pids $$!"; \
	run_backend_target background-worker-run & pids="$$pids $$!"; \
	run_backend_target ep-api-run & pids="$$pids $$!"; \
	run_backend_target ep-worker-run & pids="$$pids $$!"; \
	cd frontend && VITE_API_URL=https://localhost:8000 npm run start


setup: _ensure-env install secrets certs build-images services-up db-migrate db-seed admin-password ## One-shot bootstrap: install, secrets, certs, services, migrations, and seed data
	@echo ""
	@echo "Setup complete. Run 'make dev' to start AO and the standalone EP API/worker."

_ensure-env:
	@if [ ! -f backend/.env ]; then \
		cp backend/.env.example backend/.env; \
		echo "Created backend/.env from .env.example"; \
	fi

# --- Local tooling ---

syn: ## Run the repository syn CLI; pass arguments with ARGS="..."
	@command -v node >/dev/null 2>&1 || { echo "syn requires Node 24; install it with: nvm install 24" >&2; exit 64; }
	@test "$$(node -p 'process.versions.node.split(".")[0]')" = "24" || { echo "syn requires Node 24; current: $$(node --version 2>/dev/null || echo none)" >&2; exit 64; }
	@test -f packages/syn/node_modules/tsx/dist/loader.mjs || { echo "syn dependencies are missing; run: make install" >&2; exit 64; }
	@node --import ./packages/syn/node_modules/tsx/dist/loader.mjs packages/syn/src/syn-cli.ts $(ARGS)

qa-plan: ## Run the QA plan CLI; pass arguments with ARGS="..."
	@test -f packages/skill-tools/node_modules/tsx/dist/loader.mjs || { echo "QA tooling dependencies are missing; run: make install" >&2; exit 64; }
	@exec node --import ./packages/skill-tools/node_modules/tsx/dist/loader.mjs packages/skill-tools/src/qa-plan/cli.ts $(ARGS)

qa-run: ## Run the QA execution CLI; pass arguments with ARGS="..."
	@test -f packages/skill-tools/node_modules/tsx/dist/loader.mjs || { echo "QA tooling dependencies are missing; run: make install" >&2; exit 64; }
	@exec node --import ./packages/skill-tools/node_modules/tsx/dist/loader.mjs packages/skill-tools/src/qa-run-cli.ts $(ARGS)

# --- Code quality ---

format: ## Format every codebase
	$(MAKE) -C backend format
	cd frontend && npm run format
	npm --prefix .github/scripts run format
	npm --prefix packages/syn run format
	npm --prefix packages/skill-tools run format

lint: ## Lint every codebase
	$(MAKE) -C backend lint
	cd frontend && npm run lint
	npm --prefix packages/syn run lint
	npm --prefix packages/skill-tools run lint

test: ## Run backend, frontend, and tooling tests
	$(MAKE) -C backend test
	cd frontend && npm test
	npm --prefix packages/syn test
	npm --prefix packages/skill-tools test

test-all: ## Run all tests including integration
	$(MAKE) -C backend test-all
	cd frontend && npm test
	npm --prefix packages/syn test
	npm --prefix packages/skill-tools test

typecheck: ## Type-check every codebase
	$(MAKE) -C backend typecheck
	cd frontend && npx tsc --noEmit
	npm --prefix packages/syn run typecheck
	npm --prefix packages/skill-tools run typecheck

# --- Infrastructure services (delegated to backend which has the correct venv context) ---

services-up: ## Start all infrastructure services in background and wait until healthy
	$(MAKE) -C backend services-run

services-down: ## Stop all services
	$(MAKE) -C backend services-stop

services-logs: ## Tail logs from all services
	$(MAKE) -C backend services-logs

# --- Database & secrets ---

secrets: ## Generate JWT keys, admin password, encryption key
	$(MAKE) -C backend secrets-generate

certs: ## Generate self-signed TLS certificates for local development
	$(MAKE) -C backend certs-generate

build-images: ## Build container images
	$(MAKE) -C backend build-images

db-migrate: ## Run database migrations
	cd backend && APP_ADMIN_PASSWORD_PATH=.secrets/admin-password uv run alembic upgrade head
	$(MAKE) -C backend ep-migrate

db-seed: ## Seed the database with required data
	$(MAKE) -C backend db-seed

admin-password: ## Sync bootstrap admin password from .secrets/admin-password into the database
	$(MAKE) -C backend admin-password

# --- Contract generation ---

gen-contracts: ## Regenerate TypeScript types from backend OpenAPI specs
	cd frontend/packages/syntara-contracts && npm run gen:local

check-openapi-breaking-pre-commit: ## Check OpenAPI breaking changes against the pull-request base
	$(MAKE) -C backend check-openapi-breaking-pre-commit

# --- Standards checks (removed from pre-commit, run in CI) ---

run-standards-checks-frontend: ## Run frontend standards checks (contract generation)
	cd frontend/packages/syntara-contracts && npm run gen:ts
	@git diff --exit-code frontend/packages/syntara-contracts/src/ || { \
		echo "Generated contracts have uncommitted changes. Commit them."; \
		exit 1; \
	}

run-standards-checks-backend: ## Run backend standards checks (API specs, code quality)
	$(MAKE) -C backend api-spec-validation
	$(MAKE) -C backend api-spec-bundle
	@git diff --exit-code backend/src/syntara/schemas/openapi.yaml || { \
		echo "Bundled OpenAPI spec has uncommitted changes. Commit them."; \
		exit 1; \
	}
	$(MAKE) -C backend api-spec-drift
	$(MAKE) -C backend generate-api-client
	@git diff --exit-code backend/src/api_client/ || { \
		echo "Generated API client has uncommitted changes. Commit them."; \
		exit 1; \
	}
	$(MAKE) -C backend check-api-paths
	$(MAKE) -C backend check-dead-code
	$(MAKE) -C backend check-cycles
	$(MAKE) -C backend check-orphans
	$(MAKE) -C backend check-openapi-breaking-pre-commit
	$(MAKE) -C backend verify-test-structure

run-standards-checks-all: run-standards-checks-frontend run-standards-checks-backend check-language-boundaries ## Run all standards checks (frontend + backend + tooling)

check-language-boundaries: ## Flag unapproved runtime scripts outside the language boundaries
	cd .github/scripts && npm run check:language-boundaries

# --- Documentation ---

docs-serve: ## Serve documentation locally with live reload (port 8080)
	mkdocs serve --dev-addr 127.0.0.1:8080

docs-build: ## Build documentation (strict mode, treats warnings as errors)
	mkdocs build --strict

# --- Upstream sync (transition period) ---

sync: ## Pull latest changes from upstream syntara repos
	bash scripts/sync-from-upstream.sh
