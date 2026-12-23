/**
 * Execution & approval polling helpers for E2E tests.
 */
import { expect, test, type Page } from '../fixtures'

import { apiRequest, getAuthToken } from './api-core'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function pendingListIncludesName(body: unknown, name: string): boolean {
  if (!isRecord(body)) return false
  const resources = body['resources']
  if (!Array.isArray(resources)) return false
  return resources.some((row) => isRecord(row) && row['name'] === name)
}

/**
 * Every execution status at which the execution will not change again on its own.
 * Single source of truth for terminal-state waits — keep new specs importing this
 * instead of defining a local copy, which tends to omit `completed_with_errors`.
 */
/**
 * Poll an execution's status via the API until it matches one of the expected values.
 * Retries every 1s until timeout (default 90s). Used to wait for Temporal state
 * transitions (e.g. "running", "paused", terminal statuses) without relying on UI updates.
 */
export async function pollExecutionStatus(
  app: Page,
  executionId: string,
  expectedStatuses: readonly string[],
  options?: { token?: string; timeout?: number }
): Promise<void> {
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  let lastStatus: string | undefined
  try {
    await expect(async () => {
      const resp = await apiRequest(app, 'get', `/executions/${executionId}`, { token })
      const exec = (await resp.json()) as { status: string }
      lastStatus = exec.status
      // Include the observed status in the failure message: on timeout this is the
      // only signal that tells "stuck pending" apart from "worker never picked it up".
      expect(expectedStatuses, `execution ${executionId} status was "${exec.status}"`).toContain(exec.status)
    }).toPass({ timeout: options?.timeout ?? 90_000, intervals: [1_000] })
  } catch (error) {
    // Attach the observed status plus the backend's failure reason so CI
    // failures carry evidence instead of a bare timeout: an execution that
    // ended in an unexpected terminal state reports its error_details and
    // each activity's error, which is the only way to distinguish a genuine
    // node failure from an environment problem in restricted CI clusters.
    if (lastStatus !== undefined) {
      try {
        const detail: Record<string, unknown> = { executionId, lastStatus, expectedStatuses }
        try {
          const execResp = await apiRequest(app, 'get', `/executions/${executionId}`, { token })
          detail.execution = await execResp.json()
          const activitiesResp = await apiRequest(app, 'get', `/executions/${executionId}/activities`, {
            token,
          })
          detail.activities = await activitiesResp.json()
        } catch {
          // The execution may be gone or the API unreachable — the status alone still helps.
        }
        await test.info().attach(`execution-${executionId}-last-status.json`, {
          body: JSON.stringify(detail, null, 2),
          contentType: 'application/json',
        })
      } catch {
        // Outside a test context (e.g. a setup script) — diagnostics are optional.
      }
    }
    throw error
  }
}

type PendingApprovalResource = { id: string; name: string }

type PendingApprovalListResponse = {
  resources?: PendingApprovalResource[]
  next?: string | null
}

const PENDING_APPROVAL_PAGE_LIMIT = 100
const PENDING_APPROVAL_MAX_NAME_SCAN_PAGES = 5

async function findPendingApprovalIdByName(
  app: Page,
  approvalName: string,
  token?: string
): Promise<string | undefined> {
  let cursor: string | undefined

  for (let page = 0; page < PENDING_APPROVAL_MAX_NAME_SCAN_PAGES; page++) {
    const params = new URLSearchParams({
      status: 'pending',
      limit: String(PENDING_APPROVAL_PAGE_LIMIT),
    })
    if (cursor) {
      params.set('cursor', cursor)
    }

    const pending = await apiRequest(app, 'get', `/approvals?${params.toString()}`, { token })
    if (!pending.ok()) {
      return undefined
    }

    const body = (await pending.json()) as PendingApprovalListResponse
    const match = body.resources?.find((resource) => resource.name === approvalName)
    if (match?.id) {
      return match.id
    }

    cursor = body.next ?? undefined
    if (!cursor) {
      break
    }
  }

  return undefined
}

/**
 * Resolves a pending approval id. Execution-scoped listing reads one response page
 * (no cursor walk); multi-approval executions rely on name match within that page
 * or the paginated global name scan below.
 */
async function findPendingApprovalId(
  app: Page,
  criteria: { approvalName: string; executionId?: string },
  token?: string
): Promise<string | undefined> {
  if (criteria.executionId) {
    const executionScoped = await apiRequest(
      app,
      'get',
      `/approvals?execution_id=${criteria.executionId}&status=pending`,
      {
        token,
      }
    )
    if (executionScoped.ok()) {
      const body = (await executionScoped.json()) as PendingApprovalListResponse
      const match = body.resources?.find((resource) => resource.name === criteria.approvalName)
      if (match?.id) {
        return match.id
      }
    }
  }

  // The /approvals endpoint does not support name filtering — scan pending approvals by name.
  return findPendingApprovalIdByName(app, criteria.approvalName, token)
}

/**
 * Poll until a pending approval is indexed and return its id.
 * Tries execution-scoped listing first (when provided), then scans pending approvals by name
 * across several paginated list requests when the first page does not contain the name.
 *
 * Default timeout is 60s (suited to Podman / merge-queue indexing lag).
 */
export async function pollPendingApprovalId(
  app: Page,
  criteria: { approvalName: string; executionId?: string },
  options?: { token?: string; timeout?: number }
): Promise<string> {
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  const timeout = options?.timeout ?? 60_000
  let approvalId = ''

  await expect(async () => {
    approvalId = (await findPendingApprovalId(app, criteria, token)) ?? ''
    expect(approvalId, `pending approval "${criteria.approvalName}" not indexed yet`).toBeTruthy()
  }).toPass({ timeout, intervals: [1_000, 2_000] })

  return approvalId
}

/**
 * Poll the approvals API until an approval with the given name is visible in the listing.
 * Use this after `pollExecutionStatus` reaches "paused" to guard against the brief async
 * gap between the execution being paused and the approval record being queryable.
 *
 * Default timeout remains 30s unless `options.timeout` is set.
 * Pass `executionId` when known so polling prefers execution-scoped listing over
 * scanning global pending pages.
 */
export async function pollApprovalVisible(
  app: Page,
  approvalName: string,
  options?: { token?: string; timeout?: number; executionId?: string }
): Promise<void> {
  await pollPendingApprovalId(
    app,
    { approvalName, executionId: options?.executionId },
    { token: options?.token, timeout: options?.timeout ?? 30_000 }
  )
}

/**
 * Poll the form prompts API until a pending prompt with the given name is listed.
 * Use after `pollExecutionStatus` reaches "paused" on real backends when Temporal is available.
 */
export async function pollFormPromptVisible(
  app: Page,
  promptName: string,
  options?: { token?: string; timeout?: number; executionId?: string }
): Promise<void> {
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  const executionId = options?.executionId
  await expect(async () => {
    const path =
      executionId && executionId.length > 0
        ? `/form_prompts?execution_id=${executionId}&status=pending&limit=100`
        : '/form_prompts?status=pending&limit=100'
    const resp = await apiRequest(app, 'get', path, { token })
    expect(pendingListIncludesName(await resp.json(), promptName)).toBe(true)
  }).toPass({ timeout: options?.timeout ?? 45_000, intervals: [1_000] })
}

export const TERMINAL_STATUSES: readonly string[] = ['completed', 'completed_with_errors', 'failed', 'cancelled']

/**
 * Poll until a PENDING approval exists for the execution (backend E2E gate).
 * Prefer this over waiting for execution status "paused" — the run can still be "running"
 * while Temporal reaches the approval node.
 */
export async function pollPendingApprovalForExecution(
  app: Page,
  executionId: string,
  options?: { token?: string; timeout?: number }
): Promise<string> {
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  let approvalId = ''
  await expect(async () => {
    const resp = await apiRequest(app, 'get', `/approvals?execution_id=${executionId}&status=pending`, { token })
    const body = (await resp.json()) as { resources?: Array<{ id: string }> }
    approvalId = body.resources?.[0]?.id ?? ''
    expect(approvalId).toBeTruthy()
  }).toPass({ timeout: options?.timeout ?? 90_000, intervals: [1_000, 2_000] })
  return approvalId
}

/** Resolve the pending approval display name for an execution (builder runs may differ from the typed step name until saved). */
export async function pollApprovalNameForExecution(
  app: Page,
  executionId: string,
  options?: { token?: string; timeout?: number }
): Promise<string> {
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  let approvalName = ''
  await expect(async () => {
    const resp = await apiRequest(app, 'get', `/approvals?execution_id=${executionId}&status=pending`, { token })
    const body = (await resp.json()) as { resources?: Array<{ name: string }> }
    approvalName = body.resources?.[0]?.name ?? ''
    expect(approvalName).toBeTruthy()
  }).toPass({ timeout: options?.timeout ?? 45_000, intervals: [1_000, 2_000] })
  return approvalName
}

/**
 * Shape of entries in `GET /executions/{id}?include=activities` → `activities[]`.
 * This is the *stripped-down* `ActivityData` schema — only `activity_id` + `status`
 * (plus timing/output). It does NOT include `node_type`, `activity_name`, or
 * `temporal_activity_id` — those only exist on the richer `ActivityExecution` schema
 * returned by `GET /executions/{id}/activities` (the dedicated activities list endpoint).
 */
type ExecutionActivityRow = {
  activity_id?: string
  status?: string
}

/** Match the approval's activity row by id, tolerating loop-iteration suffixes (`{id}_iter_N`). */
function formatApprovalActivityHint(
  approvalNodeId: string | undefined,
  activities: ExecutionActivityRow[] | undefined
): string {
  if (!activities?.length) return 'activities=not_loaded_or_empty (check ?include=activities)'
  const match =
    approvalNodeId != null
      ? (activities.find((a) => a.activity_id === approvalNodeId) ??
        activities.find((a) => a.activity_id?.startsWith(`${approvalNodeId}_iter_`)) ??
        activities.find((a) => a.activity_id?.startsWith(`${approvalNodeId}#`)))
      : undefined
  if (!match) {
    const allIds = activities.map((a) => `${a.activity_id ?? '?'}:${a.status ?? '?'}`).join(', ')
    return `approval_activity_not_found (all activities: ${allIds})`
  }
  return `approval_activity(id=${match.activity_id ?? '?'}, status=${match.status ?? '?'})`
}

/** After reject, poll until execution is terminal; surfaces signal/Temporal context on timeout. */
export async function pollExecutionTerminalAfterReject(
  app: Page,
  executionId: string,
  approvalId: string,
  options?: { token?: string; timeout?: number }
): Promise<void> {
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  const timeout = options?.timeout ?? 120_000
  await pollApprovalStatusById(app, approvalId, 'rejected', { token, timeout: 30_000 })
  await expect(async () => {
    const [execResp, apprResp] = await Promise.all([
      apiRequest(app, 'get', `/executions/${executionId}?include=activities`, { token }),
      apiRequest(app, 'get', `/approvals/${approvalId}`, { token }),
    ])
    const exec = (await execResp.json()) as { status: string; activities?: ExecutionActivityRow[] }
    const appr = (await apprResp.json()) as {
      status?: string
      approval_node_id?: string
    }
    const terminals = [...TERMINAL_STATUSES]
    const settled = terminals.includes(exec.status)
    const activityHint = formatApprovalActivityHint(appr.approval_node_id, exec.activities)
    expect(
      settled,
      [
        'Expected terminal execution after reject (approval row is rejected but run did not finish).',
        `execution.status=${exec.status}, approval.status=${appr.status ?? 'unknown'}.`,
        `approval_node_id=${appr.approval_node_id ?? '?'}.`,
        activityHint + '.',
        'If the approval activity status above is still "waiting", Temporal never completed it',
        '(check API logs for "Async activity already completed or timed out (idempotent no-op)").',
        'If it already shows "completed", the activity finished but execution status sync is lagging/stuck',
        '— a different bug (see activity_execution_state._maybe_update_execution_paused_status).',
      ].join(' ')
    ).toBe(true)
  }).toPass({ timeout, intervals: [1_000, 2_000, 3_000] })
}

/** Poll GET /approvals/{id} until the record reaches the expected decision status. */
export async function pollApprovalStatusById(
  app: Page,
  approvalId: string,
  expectedStatus: string,
  options?: { token?: string; timeout?: number }
): Promise<void> {
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  const expected = expectedStatus.toLowerCase()
  await expect(async () => {
    const resp = await apiRequest(app, 'get', `/approvals/${approvalId}`, { token })
    const body = (await resp.json()) as { status?: string }
    expect(body.status?.toLowerCase()).toBe(expected)
  }).toPass({ timeout: options?.timeout ?? 30_000, intervals: [1_000] })
}

/** Poll until an approval for this execution reaches the expected decision status (e.g. rejected). */
export async function pollApprovalStatusForExecution(
  app: Page,
  executionId: string,
  expectedStatus: string,
  options?: { token?: string; timeout?: number }
): Promise<void> {
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  const expected = expectedStatus.toLowerCase()
  await expect(async () => {
    const resp = await apiRequest(app, 'get', `/approvals?execution_id=${executionId}&limit=20`, { token })
    const body = (await resp.json()) as { resources?: Array<{ status: string }> }
    const statuses = (body.resources ?? []).map((r) => r.status.toLowerCase())
    expect(statuses).toContain(expected)
  }).toPass({ timeout: options?.timeout ?? 30_000, intervals: [1_000] })
}

/** Request cancellation and wait until the execution reaches a terminal status. */
export async function cancelExecutionViaApi(
  app: Page,
  executionId: string,
  options?: { token?: string; timeout?: number }
): Promise<void> {
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  const resp = await apiRequest(app, 'post', `/executions/${executionId}/cancel`, { token })
  expect(resp.ok() || resp.status() === 202, `cancel execution ${executionId} failed: ${resp.status()}`).toBeTruthy()
  await pollExecutionStatus(app, executionId, [...TERMINAL_STATUSES], {
    token,
    timeout: options?.timeout ?? 90_000,
  })
}
