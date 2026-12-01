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
    // Attach the last observed status so CI failures carry evidence instead of a bare timeout.
    if (lastStatus !== undefined) {
      try {
        await test.info().attach(`execution-${executionId}-last-status.json`, {
          body: JSON.stringify({ executionId, lastStatus, expectedStatuses }),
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
      const body = (await executionScoped.json()) as { resources?: PendingApprovalResource[] }
      const match = body.resources?.find((resource) => resource.name === criteria.approvalName) ?? body.resources?.[0]
      if (match?.id) {
        return match.id
      }
    }
  }

  // The /approvals endpoint does not support name filtering — scan pending approvals by name.
  const pending = await apiRequest(app, 'get', '/approvals?status=pending&limit=100', { token })
  if (!pending.ok()) {
    return undefined
  }
  const body = (await pending.json()) as { resources?: PendingApprovalResource[] }
  return body.resources?.find((resource) => resource.name === criteria.approvalName)?.id
}

/**
 * Poll until a pending approval is indexed and return its id.
 * Tries execution-scoped listing first (when provided), then scans pending approvals by name.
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
 */
export async function pollApprovalVisible(
  app: Page,
  approvalName: string,
  options?: { token?: string; timeout?: number }
): Promise<void> {
  await pollPendingApprovalId(app, { approvalName }, options)
}
