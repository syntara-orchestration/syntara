/**
 * Execution & approval polling helpers for E2E tests.
 */
import { expect, test, type Page } from '../fixtures'

import { apiRequest, getAuthToken } from './api-core'

/**
 * Every execution status at which the execution will not change again on its own.
 * Single source of truth for terminal-state waits — keep new specs importing this
 * instead of defining a local copy, which tends to omit `completed_with_errors`.
 */
export const TERMINAL_STATUSES: readonly string[] = ['completed', 'completed_with_errors', 'failed', 'cancelled']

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
