/**
 * E2E Tests: Manual Trigger (UI-18)
 *
 * Epic: AAP-70960
 * Objective: Verify that a Manual trigger can be configured.
 *
 * Critical paths covered:
 * - Creating a workflow with a manual trigger and saving it
 * - Manual trigger form renders with name field
 * - Canvas rendering: trigger node displays with custom name
 * - Workflow can be manually run from the canvas (run details panel opens)
 * - Trigger node shows a Success badge after the run starts
 *
 * Note: assert Success on the trigger node only. do not wait for the script
 * node's badge. CI script activities often fail under load
 * (`Script activity failed unexpectedly` / TimeoutError), so requiring both
 * badges flakes. same limitation as the skipped UI-20 tests in
 * `manual-run-canvas.spec.ts`.
 */

import { test, expect, toAppUrl } from '../fixtures'
import { addManualTrigger, addScriptStep } from '../helpers/v2-steps'
import { buildUniqueName, deleteWorkflow, selectProjectIfRequired } from '../helpers/workflows'
import { ensureProject } from '../utils/api'

test.describe('Manual Trigger', () => {
  test('creates workflow with manual trigger and verifies canvas display', async ({ app }) => {
    // Real-backend run + canvas polls exceed default 60s; Konflux does not set CI=true (no retries).
    test.setTimeout(240_000)
    const workflowName = buildUniqueName('e2e-manual')

    await ensureProject(app)
    await app.goto(toAppUrl('/workflow-builder/new'))

    try {
      await addManualTrigger(app, 'Start workflow')
      await addScriptStep(app, 'Process data', 'print("processing")')

      await selectProjectIfRequired(app)
      await app.getByPlaceholder('Workflow name').fill(workflowName)
      await app.getByRole('button', { name: 'Save workflow' }).click()
      await expect(app).toHaveURL(/workflow-builder\/(?!new)[a-f0-9-]+/, { timeout: 15_000 })

      await app.goto(toAppUrl('/workflows'))
      await expect(app.getByRole('grid', { name: 'Workflows table' })).toBeVisible({ timeout: 15_000 })
      await app.getByPlaceholder('Filter by name').fill(workflowName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(app.getByRole('link', { name: workflowName, exact: true })).toBeVisible({ timeout: 30_000 })

      await app.getByRole('link', { name: workflowName, exact: true }).click()

      // Wait for builder to load
      await expect(app).toHaveURL(/workflow-builder\/(?!new)/, { timeout: 15_000 })

      const layoutButton = app.getByRole('button', { name: 'Reset layout', exact: true })
      await expect(layoutButton).toBeVisible({ timeout: 10_000 })

      const triggerNode = app
        .locator('[role="group"][aria-roledescription="node"]')
        .filter({ hasText: 'Start workflow' })
      const scriptNode = app.locator('[role="group"][aria-roledescription="node"]').filter({ hasText: 'Process data' })

      // Konflux does not set CI=true; use merge_group-style budgets (see test.setTimeout above).
      const loadRetryTimeoutMs = 90_000

      // Reset layout positions nodes and paints edges; under MQ load one click is sometimes not enough.
      await expect(async () => {
        await layoutButton.click()
        await triggerNode.waitFor({ state: 'visible', timeout: 15_000 })
        await expect(triggerNode).toBeVisible()
        await expect(scriptNode).toBeVisible()

        const pathData = await app.evaluate(
          () => document.querySelector('svg g.react-flow__edge path')?.getAttribute('d') ?? null
        )
        expect(pathData).toMatch(/^M/)

        const edgeCount = await app.locator('[role="group"][aria-roledescription="edge"]').count()
        expect(edgeCount).toBeGreaterThanOrEqual(1)
      }).toPass({ timeout: loadRetryTimeoutMs, intervals: [500, 1_000, 2_000] })

      // Test the full end-to-end journey: now run the workflow from the canvas
      const runButton = app.getByRole('button', { name: 'Run' })
      await expect(runButton).toBeVisible()
      await expect(runButton).toBeEnabled()

      await runButton.click()
      const dialog = app.getByRole('dialog')
      await expect(dialog).toBeVisible()

      // After reopening a saved workflow, the UI may detect state differences as unsaved changes
      await dialog.getByRole('button', { name: /Run now|Save and run/ }).click()
      await expect(dialog).not.toBeVisible()

      // Run details and trigger Success badges arrive over WebSocket; poll like canvas edges.
      await expect(async () => {
        await expect(app.getByRole('heading', { name: 'Run details' })).toBeVisible({ timeout: 15_000 })
        // Trigger completed successfully. do not require the script node's badge; see file header.
        await expect(triggerNode.getByRole('img', { name: 'Success' })).toBeVisible({ timeout: 15_000 })
      }).toPass({ timeout: loadRetryTimeoutMs, intervals: [500, 1_000, 2_000] })
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('trigger form shows name field with default value', async ({ app }) => {
    await ensureProject(app)
    await app.goto(toAppUrl('/workflow-builder/new'))

    await expect(app.getByRole('heading', { name: /select a trigger step/i })).toBeVisible({ timeout: 10_000 })
    await app.getByRole('button', { name: 'Manual trigger' }).click()

    const nameInput = app.getByRole('textbox', { name: 'Name', exact: true })
    await expect(nameInput).toBeVisible()
    await expect(nameInput).toHaveValue('Trigger')
  })
})
