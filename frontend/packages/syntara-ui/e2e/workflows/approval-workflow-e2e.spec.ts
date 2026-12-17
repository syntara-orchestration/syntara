import { type Page } from '../fixtures'
import { test, expect } from '../fixtures'
import { navigateToApprovalAndOpen } from '../helpers/approvals'
import { addApprovalStepWithBranch } from '../helpers/v2-steps'
import { runWorkflowFromBuilder, waitForExecutionPaused } from '../helpers/workflow-run'
import { buildUniqueName, createBasicWorkflowViaApi, openWorkflowInBuilder } from '../helpers/workflows'
import { apiRequest, pollApprovalVisible } from '../utils/api'

/**
 * Helper: Create a workflow with an approval node and run it to create a pending approval.
 * Returns workflow ID and approval node name for cleanup and filtering.
 */
async function createPendingApproval(app: Page): Promise<{ workflowId: string; approvalName: string }> {
  const workflowName = buildUniqueName('e2e-approval-test')
  const approvalName = buildUniqueName('approval')

  const { id } = await createBasicWorkflowViaApi(app, workflowName, 'Pre-approval step')
  await openWorkflowInBuilder(app, workflowName, id)
  const workflowId = app.url().match(/workflow-builder\/([^/?]+)/)?.[1]
  if (!workflowId) throw new Error('Failed to extract workflow ID')

  // Add approval node and save
  await addApprovalStepWithBranch(app, approvalName)
  await app.getByRole('button', { name: 'Save', exact: true }).click()
  await runWorkflowFromBuilder(app)

  const reachedApproval = await waitForExecutionPaused(app)
  expect(reachedApproval, 'Execution stayed Pending — Temporal worker may not be running').toBeTruthy()

  const executionId = app.url().match(/\/executions\/([^/?]+)/)?.[1]
  await pollApprovalVisible(app, approvalName, executionId ? { executionId } : undefined)

  return { workflowId, approvalName }
}

/**
 * E2E Tests: Approval Workflow — Previous Step Output Display
 *
 * This file tests the unique capability of viewing previous step output
 * in the approval panel. Other approval workflow behaviors are covered by:
 *
 * - Approve/reject flows: `e2e/workflows/approvals.spec.ts` (UI-29, UI-30)
 * - Filtering: `e2e/workflows/approvals.spec.ts` (user filters approvals by name and status)
 * - Navigation: `e2e/workflows/approval-side-panel.spec.ts` (clicking approval name navigates...)
 *
 * Critical path covered:
 * - View pending approval with previous step output displayed in panel
 */
test.describe('Approval Workflow E2E', () => {
  test.skip(!process.env['SYNTARA_E2E_HAS_TEMPORAL_WORKER'], 'Temporal worker unavailable (globalSetup probe)')

  test('view pending approval with previous step output', async ({ app }) => {
    // Create a pending approval (workflow has a script node before the approval node)
    const approval = await createPendingApproval(app)

    try {
      // Navigate to the approval and open the panel
      await navigateToApprovalAndOpen(app, approval.approvalName)

      // Verify previous step output is present in the approval context JSON
      const codeBlock = app.getByTestId('code-block-wrapper')
      await expect(codeBlock).toContainText('hello', { timeout: 15_000 })
    } finally {
      await apiRequest(app, 'delete', `/workflows/${approval.workflowId}`).catch(() => {})
    }
  })
})
