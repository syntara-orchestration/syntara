import { type Page } from '../fixtures'
import { test, expect } from '../fixtures'
import { addApprovalStepWithBranch } from '../helpers/v2-steps'
import { runWorkflowFromBuilder, waitForExecutionPaused, waitForExecutionTerminal } from '../helpers/workflow-run'
import { buildUniqueName, createBasicWorkflowViaApi, openWorkflowInBuilder, deleteWorkflow } from '../helpers/workflows'

/**
 * E2E Tests: Approval Pending Badge Display
 *
 * Verifies that the "Pending approval" badge appears in all three locations when an
 * execution has a pending approval:
 * 1. Executions list table
 * 2. Workflow run history panel
 * 3. Execution detail page header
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

test.describe('Approval Pending Badge', () => {
  test.skip(!process.env['SYNTARA_E2E_HAS_TEMPORAL_WORKER'], 'Temporal worker unavailable (globalSetup probe)')

  test('shows "Pending approval" badge in all three locations when execution has pending approval', async ({ app }) => {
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
      const badgeInDetail = pageHeader.getByText('Pending approval')
      await expect(badgeInDetail).toBeVisible({ timeout: 5_000 })

      // ===================================================================
      // LOCATION 2: Workflow Run History Panel
      // ===================================================================
      // Navigate back to the workflow builder
      await app.goto(`/workflow-builder/${workflowId}`)
      await expect(app.getByPlaceholder('Workflow name')).toBeVisible({ timeout: 10_000 })

      // Open the run history panel via the kebab menu
      const kebab = app.getByRole('button', { name: 'Workflow actions' })
      await expect(kebab).toBeVisible({ timeout: 5_000 })
      await kebab.click()
      await app.getByRole('menuitem', { name: /Run history/i }).click()

      // Verify badge appears in the history panel.
      // PF6 SimpleList in grouped mode does not apply aria-label to any
      // role="list" element, so confirm the panel via its heading instead.
      await expect(app.getByRole('heading', { name: 'Run History' })).toBeVisible({ timeout: 5_000 })
      const badgeInHistory = app.getByText('Pending approval')
      await expect(badgeInHistory).toBeVisible({ timeout: 15_000 })

      // ===================================================================
      // LOCATION 3: Executions List Table
      // ===================================================================
      // Navigate to executions list
      await app.goto('/executions')

      // Wait for the table to load
      const executionsTable = app.getByRole('grid', { name: 'Executions table' })
      await expect(executionsTable).toBeVisible({ timeout: 15_000 })

      // Find the row with our execution ID and verify badge is visible
      const executionRow = executionsTable.locator('tr', { has: app.getByText(executionId.slice(0, 8)) })
      const badgeInList = executionRow.getByText('Pending approval')

      await expect(badgeInList).toBeVisible({ timeout: 5_000 })

      // Verify the badge appears alongside the "Paused" status
      const pausedStatus = executionRow.getByText('Paused')
      await expect(pausedStatus).toBeVisible()

      // ===================================================================
      // VERIFICATION: Filter by "Pending approval" via Status filter
      // ===================================================================
      await applyPendingApprovalStatusFilter(app)
      await expect(app).toHaveURL(/approval_pending=true/)
      await expect(badgeInList).toBeVisible()
    } finally {
      // Cleanup: Delete the workflow
      if (workflowName) {
        await deleteWorkflow(app, workflowName)
      }
    }
  })

  test('does NOT show "Pending approval" badge when execution has no pending approvals', async ({ app }) => {
    // Triples the 60s default timeout: under Konflux cluster load a Temporal execution
    // can take longer than the default budget to reach a terminal state.
    test.slow()

    let workflowName: string | undefined

    try {
      workflowName = buildUniqueName('no-approval-badge-test')

      // Create a simple workflow WITHOUT approval node
      const { id } = await createBasicWorkflowViaApi(app, workflowName, 'Simple step')
      await openWorkflowInBuilder(app, workflowName, id)
      const workflowId = app.url().match(/workflow-builder\/([^/?]+)/)?.[1]
      if (!workflowId) throw new Error('Failed to extract workflow ID')

      // createBasicWorkflowViaApi already saves the workflow, so Run button should be enabled
      await runWorkflowFromBuilder(app)

      // Extract execution ID from URL for later verification
      const executionId = app.url().match(/executions\/([^/?]+)/)?.[1]
      if (!executionId) throw new Error('Failed to extract execution ID')

      // Wait for the execution to reach a terminal state and for the header status
      // badge to reflect it. Polls the API first: the badge and activity rows are
      // driven by WebSocket patches that can lag under CI load, and the backend is
      // the source of truth for "the execution finished".
      await waitForExecutionTerminal(app, executionId)

      // Verify the "Pending approval" badge does NOT appear in the execution detail header.
      // This must be true regardless of whether the execution succeeded or failed,
      // because this workflow has NO approval node.
      await expect(app.getByTestId('approval-status-badge')).toHaveCount(0)

      // Navigate to executions list
      await app.goto('/executions')
      const executionsTable = app.getByRole('grid', { name: 'Executions table' })
      await expect(executionsTable).toBeVisible({ timeout: 15_000 })

      // Find the specific row for this execution
      const executionRow = executionsTable.locator('tr', { has: app.getByText(executionId.slice(0, 8)) })

      // First ensure the row exists in the table (our execution should be visible)
      await expect(executionRow).toBeVisible({ timeout: 10_000 })

      // Then verify no "Pending approval" badge appears in that row
      // Use toHaveCount(0) which is more reliable for negative assertions than not.toBeAttached()
      const pendingBadgeInRow = executionRow.getByText('Pending approval', { exact: true })
      await expect(pendingBadgeInRow).toHaveCount(0)
    } finally {
      // Cleanup: Delete the workflow
      if (workflowName) {
        await deleteWorkflow(app, workflowName)
      }
    }
  })
})
