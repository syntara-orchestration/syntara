import { type Page } from '../fixtures'
import { test, expect } from '../fixtures'
import { addApprovalStepWithBranch } from '../helpers/v2-steps'
import { runWorkflowFromBuilder, waitForExecutionPaused } from '../helpers/workflow-run'
import { buildUniqueName, createBasicWorkflowViaApi, openWorkflowInBuilder, deleteWorkflow } from '../helpers/workflows'

/**
 * E2E Tests: Paused execution status display
 *
 * Verifies that an execution paused on an approval shows "Waiting for input"
 * (and no separate "Pending approval" badge) in all three locations:
 * 1. Executions list table
 * 2. Workflow run history panel
 * 3. Execution detail page header
 *
 * Also verifies the "Pending approval" status filter still narrows the list
 * via the approval_pending query param.
 *
 * This tests the full flow: Database → API → WebSocket → UI
 */

/**
 * Helper: Create a workflow with an approval node and run it to create a pending approval.
 * Returns workflow ID and execution ID for verification and cleanup.
 */
async function createPendingApproval(
  app: Page
): Promise<{ workflowId: string; executionId: string; workflowName: string }> {
  const workflowName = buildUniqueName('approval-badge-test')
  const approvalName = buildUniqueName('approval')

  const { id } = await createBasicWorkflowViaApi(app, workflowName, 'Pre-approval step')
  await openWorkflowInBuilder(app, workflowName, id)
  const workflowId = app.url().match(/workflow-builder\/([^/?]+)/)?.[1]
  if (!workflowId) throw new Error('Failed to extract workflow ID')

  // Add approval node and save
  await addApprovalStepWithBranch(app, approvalName)
  await app.getByRole('button', { name: 'Save workflow' }).click()
  await runWorkflowFromBuilder(app)

  // Extract execution ID from URL
  const executionId = app.url().match(/executions\/([^/?]+)/)?.[1]
  if (!executionId) throw new Error('Failed to extract execution ID')

  // Wait for execution to reach approval and pause
  const reachedApproval = await waitForExecutionPaused(app)
  expect(reachedApproval, 'Execution stayed Pending — Temporal worker may not be running').toBeTruthy()

  return { workflowId, executionId, workflowName }
}

async function applyPendingApprovalStatusFilter(app: Page): Promise<void> {
  const filterToolbar = app.getByRole('search', { name: 'Filters' })
  await expect(filterToolbar).toBeVisible()

  await filterToolbar.getByRole('button', { name: 'Workflow name', exact: true }).click()
  await app.getByRole('option', { name: 'Status' }).click()

  await filterToolbar.getByRole('button', { name: 'Filter by status' }).click()
  await app.getByRole('option', { name: 'Pending approval' }).click()
}

test.describe('Paused execution status', () => {
  test.skip(!process.env['SYNTARA_E2E_HAS_TEMPORAL_WORKER'], 'Temporal worker unavailable (globalSetup probe)')

  test('shows "Waiting for input" in all three locations when execution has pending approval', async ({ app }) => {
    let workflowName: string | undefined

    try {
      const result = await createPendingApproval(app)
      workflowName = result.workflowName
      const { workflowId, executionId } = result

      // ===================================================================
      // LOCATION 1: Execution Detail Page Header
      // ===================================================================
      // We're already on the execution detail page from createPendingApproval
      const pageHeader = app.getByTestId('page-header')
      await expect(pageHeader.getByTestId('execution-status-badge')).toHaveText('Waiting for input', {
        timeout: 5_000,
      })
      await expect(pageHeader.getByText('Pending approval')).toHaveCount(0)

      // ===================================================================
      // LOCATION 2: Workflow Run History Panel
      // ===================================================================
      await app.goto(`/workflow-builder/${workflowId}`)
      await expect(app.getByPlaceholder('Workflow name')).toBeVisible({ timeout: 10_000 })

      const kebab = app.getByRole('button', { name: 'Workflow actions' })
      await expect(kebab).toBeVisible({ timeout: 5_000 })
      await kebab.click()
      await app.getByRole('menuitem', { name: /Run history/i }).click()

      // PF6 SimpleList in grouped mode does not apply aria-label to any
      // role="list" element, so confirm the panel via its heading instead.
      await expect(app.getByRole('heading', { name: 'Run History' })).toBeVisible({ timeout: 5_000 })
      await expect(app.getByText('Waiting for input', { exact: true })).toBeVisible({ timeout: 15_000 })

      // ===================================================================
      // LOCATION 3: Executions List Table
      // ===================================================================
      await app.goto('/executions')

      const executionsTable = app.getByRole('grid', { name: 'Executions table' })
      await expect(executionsTable).toBeVisible({ timeout: 15_000 })

      const executionRow = executionsTable.locator('tr', { has: app.getByText(executionId.slice(0, 8)) })
      const statusInList = executionRow.getByText('Waiting for input', { exact: true })
      await expect(statusInList).toBeVisible({ timeout: 5_000 })
      await expect(executionRow.getByText('Pending approval', { exact: true })).toHaveCount(0)

      // ===================================================================
      // VERIFICATION: Filter by "Pending approval" via Status filter
      // ===================================================================
      await applyPendingApprovalStatusFilter(app)
      await expect(app).toHaveURL(/approval_pending=true/)
      await expect(statusInList).toBeVisible()
    } finally {
      if (workflowName) {
        await deleteWorkflow(app, workflowName)
      }
    }
  })
})
