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
  const token = options?.token ?? (await getAuthToken(app)) ?? undefined
  // The /approvals endpoint does not support name filtering — scan pending approvals by name.
  await expect(async () => {
    const resp = await apiRequest(app, 'get', '/approvals?status=pending&limit=100', { token })
    const body = (await resp.json()) as { resources?: Array<{ name: string }> }
    const found = body.resources?.some((r) => r.name === approvalName)
    expect(found).toBe(true)
  }).toPass({ timeout: options?.timeout ?? 30_000, intervals: [1_000] })
}
