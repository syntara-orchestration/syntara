#!/usr/bin/env bash
# Prepare the Execution Plane side of an e2e run whose stack is already up.
#
# `make test-e2e-ep` calls this from tools/scripts/e2e-run.sh right after the
# compose stack (with the execution-plane profile) is healthy. The backend CI
# job starts its own stack and calls it directly, so both paths share one
# implementation.
#
# What it does:
#   1. Import the script-node images from a syntara-step-types checkout into the
#      kind cluster. Dispatch resolves its workload image from the
#      ExecutionPlanePlugin registry (quay.io/aap/.../ao-{python,bash}-rhel9:devel)
#      and nothing publishes those images, so without this every script node pod
#      dies on ErrImagePull.
#   2. Register the kind cluster as an execution target through Syntara (see
#      tools/deploy_kind_execution_target.py: EP resolves cluster credentials
#      through Syntara, so the Cluster has to be a Syntara integration).
#   3. Report the EP_* variables the pytest run needs, on stdout as `export`
#      lines or in $GITHUB_ENV when that is set.
#
# Environment:
#   EP_REPOSITORY            syntara-execution-plane checkout
#                            (default: ../../syntara-execution-plane)
#   STEP_TYPES_REPOSITORY    syntara-step-types checkout
#                            (default: ../../syntara-step-types)
#   EP_KIND_CLUSTER          kind cluster name (default: ep-kind)
#   EP_API_URL               EP API as seen from here (default: https://localhost:$EP_API_PORT)
#   EP_API_PORT              published EP API port (default: 8001)
#   EP_API_CA_FILE           CA that signs the EP API cert (default: .secrets/certs/ca.pem)
#   EP_AO_JWT_PRIVATE_KEY_FILE
#                            Syntara's ES256 signing key (default: .secrets/jwt-primary.pem)
#   EP_AO_JWT_ISSUER         must match the EP's issuer, which follows
#                            APP_SERVER_PUBLIC_URL (default: https://0.0.0.0:8000)
#   AO_API_URL               Syntara API as seen from here (default: https://localhost:8000)
#   AO_ADMIN_PASSWORD_FILE   admin password for the Syntara integration (default: .secrets/admin-password)

set -euo pipefail

BACKEND_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${BACKEND_DIR}"

EP_REPOSITORY="${EP_REPOSITORY:-../../syntara-execution-plane}"
STEP_TYPES_REPOSITORY="${STEP_TYPES_REPOSITORY:-../../syntara-step-types}"
EP_KIND_CLUSTER="${EP_KIND_CLUSTER:-ep-kind}"
EP_API_PORT="${EP_API_PORT:-8001}"
EP_API_URL="${EP_API_URL:-https://localhost:${EP_API_PORT}}"
EP_API_CA_FILE="${EP_API_CA_FILE:-${BACKEND_DIR}/.secrets/certs/ca.pem}"
EP_AO_JWT_PRIVATE_KEY_FILE="${EP_AO_JWT_PRIVATE_KEY_FILE:-${BACKEND_DIR}/.secrets/jwt-primary.pem}"
AO_API_URL="${AO_API_URL:-https://localhost:8000}"
AO_ADMIN_PASSWORD_FILE="${AO_ADMIN_PASSWORD_FILE:-${BACKEND_DIR}/.secrets/admin-password}"
# Same resolution as e2e-run.sh: APP_SERVER_PUBLIC_URL from .env wins over the
# compose default, because that is what the EP service is given. The probe is
# guarded: CI has no backend/.env, and under `set -e` with pipefail a failing
# grep in a command substitution aborts the whole script with its status.
if [[ -f .env ]]; then
    EP_AO_JWT_ISSUER="${EP_AO_JWT_ISSUER:-$(grep -E '^APP_SERVER_PUBLIC_URL=' .env | tail -1 | cut -d= -f2- | cut -d'#' -f1 | tr -d '"' | xargs)}"
fi
EP_AO_JWT_ISSUER="${EP_AO_JWT_ISSUER:-${APP_SERVER_PUBLIC_URL:-https://0.0.0.0:8000}}"

EP_REPOSITORY="$(cd "${EP_REPOSITORY}" && pwd)"
STEP_TYPES_REPOSITORY="$(cd "${STEP_TYPES_REPOSITORY}" 2>/dev/null && pwd || echo "")"

ensure_ep_binaries() {
    command -v kind >/dev/null 2>&1 && command -v kubectl >/dev/null 2>&1
}

load_step_images() {
    local node="${EP_KIND_CLUSTER}-control-plane"
    if ! podman container exists "${node}"; then
        echo "⚠️  No ${node} container; skipping the step image import" >&2
        return 0
    fi
    if [[ -z "${STEP_TYPES_REPOSITORY}" || ! -f "${STEP_TYPES_REPOSITORY}/script-bash/Containerfile" ]]; then
        echo "⚠️  No syntara-step-types checkout; script nodes will fail to pull" \
            "quay.io/aap/.../ao-*-rhel9:devel unless the images are otherwise available" >&2
        return 0
    fi
    local image plugin_dir full
    for image in ao-python-rhel9 ao-bash-rhel9; do
        case "${image}" in
            ao-python-rhel9) plugin_dir=script-python ;;
            ao-bash-rhel9) plugin_dir=script-bash ;;
        esac
        full="quay.io/aap/ansible-automation-platform/${image}:devel"
        echo "📦 Building ${full} from ${STEP_TYPES_REPOSITORY}..."
        if ! podman build -q -f "${STEP_TYPES_REPOSITORY}/${plugin_dir}/Containerfile" \
            -t "${full}" "${STEP_TYPES_REPOSITORY}" > /dev/null; then
            echo "⚠️  Failed to build ${full}; script nodes needing it will fail" >&2
            continue
        fi
        # kind load is unreliable with the podman provider; import directly into
        # the node's containerd image store instead.
        if ! podman save "${full}" | podman exec -i "${node}" ctr --namespace=k8s.io images import - > /dev/null 2>&1; then
            echo "⚠️  Failed to import ${full} into ${node}" >&2
        fi
    done
}

register_execution_target() {
    echo "🌐 Registering the ${EP_KIND_CLUSTER} kind cluster as the EP dispatch target..."
    (
        cd "${EP_REPOSITORY}"
        EP_API_URL="${EP_API_URL}" \
        EP_API_CA_FILE="${EP_API_CA_FILE}" \
        EP_AO_JWT_PRIVATE_KEY_FILE="${EP_AO_JWT_PRIVATE_KEY_FILE}" \
        EP_AO_JWT_ISSUER="${EP_AO_JWT_ISSUER}" \
        uv run python -m tools.deploy_kind_execution_target \
            --cluster-name "${EP_KIND_CLUSTER}" \
            --api-url "${EP_API_URL}" \
            --ao-api-url "${AO_API_URL}" \
            --create-ao-credential \
            --ao-admin-password-file "${AO_ADMIN_PASSWORD_FILE}" \
            --ao-insecure \
            --wait-for-api 60
    )
}

report_environment() {
    local assignments=(
        "EP_API_URL=${EP_API_URL}"
        "EP_API_CA_FILE=${EP_API_CA_FILE}"
        "EP_AO_JWT_PRIVATE_KEY_FILE=${EP_AO_JWT_PRIVATE_KEY_FILE}"
        "EP_AO_JWT_ISSUER=${EP_AO_JWT_ISSUER}"
    )
    if [[ -n "${GITHUB_ENV:-}" ]]; then
        printf '%s\n' "${assignments[@]}" >> "${GITHUB_ENV}"
        return 0
    fi
    local assignment
    for assignment in "${assignments[@]}"; do
        printf 'export %s\n' "${assignment}"
    done
}

if ! ensure_ep_binaries; then
    echo "❌ 'kind' and 'kubectl' are required for the Execution Plane e2e (install them or add them to PATH)" >&2
    exit 1
fi

load_step_images
register_execution_target
report_environment
