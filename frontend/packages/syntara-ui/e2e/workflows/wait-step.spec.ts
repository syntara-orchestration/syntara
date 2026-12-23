/**
 * E2E Tests: Wait Step Configuration [UI-17]
 *
 * Critical paths covered:
 * - Adding a Wait step to the workflow canvas
 * - Configuring duration-based wait with time units (seconds, minutes, hours, days)
 * - Saving and verifying configuration persistence
 * - Reopening saved steps to verify data persists
 *
 * Edge cases:
 * - Different time units (seconds, minutes, hours, days)
 * - Multiple time units combined (e.g., 1 hour 30 minutes)
 * - Reconfiguring duration values
 *
 * Note: Based on actual implementation (Screenshot 2026-06-26), only duration mode
 * is supported. Timestamp-based wait mentioned in test procedure is not implemented.
 */

import type { Locator } from '@playwright/test'

import { test, expect } from '../fixtures'
import { addWaitStep } from '../helpers/v2-steps-loop'
import {
  buildUniqueName,
  closeStepEditorPanel,
  deleteWorkflow,
  openStepForEditing,
  saveAndCloseStepForm,
  saveWorkflow,
  startWorkflowWithTrigger,
  verifyStepVisible,
} from '../helpers/workflows'

function waitDurationSpinbutton(panel: Locator, unit: string) {
  return panel.getByRole('spinbutton', { name: new RegExp(unit, 'i') })
}

test.describe('Wait Step Configuration', () => {
  test.beforeEach(async ({ app }) => {
    await app.addInitScript(() => {
      localStorage.removeItem('syn.flags.workflow_builder_qol')
    })
  })

  test('adds Wait step with duration and verifies persistence', async ({ app }) => {
    const workflowName = buildUniqueName('e2e-wait')

    try {
      await startWorkflowWithTrigger(app)

      // Add Wait step with 30 seconds
      await addWaitStep(app, 'Wait 30s', { seconds: 30 })
      await verifyStepVisible(app, 'Wait 30s')

      // Save and verify persistence
      // saveWorkflow now gates on the create response, so no URL guard is needed
      await saveWorkflow(app, workflowName)

      // Reopen to verify configuration persisted
      await openStepForEditing(app, 'Wait 30s')
      const panel = app.getByTestId('step-editor-panel')
      await expect(waitDurationSpinbutton(panel, 'Seconds')).toHaveValue('30')
      await closeStepEditorPanel(app)
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('configures Wait step with multiple time units', async ({ app }) => {
    const workflowName = buildUniqueName('e2e-wait-multi')

    try {
      await startWorkflowWithTrigger(app)

      // Add Wait step with hours and minutes
      await addWaitStep(app, 'Wait 1h 30m', { hours: 1, minutes: 30 })
      await saveWorkflow(app, workflowName)

      // Verify both time units persisted
      await openStepForEditing(app, 'Wait 1h 30m')
      const multiPanel = app.getByTestId('step-editor-panel')
      await expect(waitDurationSpinbutton(multiPanel, 'Hours')).toHaveValue('1')
      await expect(waitDurationSpinbutton(multiPanel, 'Minutes')).toHaveValue('30')
      await closeStepEditorPanel(app)
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('configures Wait step with all time units combined', async ({ app }) => {
    const workflowName = buildUniqueName('e2e-wait-all')

    try {
      await startWorkflowWithTrigger(app)

      // Add Wait step with all four time units
      await addWaitStep(app, 'Wait all units', {
        days: 1,
        hours: 2,
        minutes: 30,
        seconds: 45,
      })
      await saveWorkflow(app, workflowName)

      // Verify all time units persisted correctly
      await openStepForEditing(app, 'Wait all units')
      const allUnitsPanel = app.getByTestId('step-editor-panel')
      await expect(waitDurationSpinbutton(allUnitsPanel, 'Days')).toHaveValue('1')
      await expect(waitDurationSpinbutton(allUnitsPanel, 'Hours')).toHaveValue('2')
      await expect(waitDurationSpinbutton(allUnitsPanel, 'Minutes')).toHaveValue('30')
      await expect(waitDurationSpinbutton(allUnitsPanel, 'Seconds')).toHaveValue('45')
      await closeStepEditorPanel(app)
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('edits Wait step duration via Update button', async ({ app }) => {
    test.slow()
    test.setTimeout(120_000)
    const workflowName = buildUniqueName('e2e-wait-edit')

    try {
      await startWorkflowWithTrigger(app)

      await addWaitStep(app, 'Wait step', { seconds: 1 })
      await saveWorkflow(app, workflowName)

      await openStepForEditing(app, 'Wait step')
      const panel = app.getByTestId('step-editor-panel')
      const secondsField = waitDurationSpinbutton(panel, 'Seconds')
      const minutesField = waitDurationSpinbutton(panel, 'Minutes')
      await expect(secondsField).toBeEditable()
      await secondsField.fill('30')
      await minutesField.fill('10')
      await expect(secondsField).toHaveValue('30')
      await expect(minutesField).toHaveValue('10')
      await saveAndCloseStepForm(app, true)

      await openStepForEditing(app, 'Wait step')
      const editorPanel = app.getByTestId('step-editor-panel')
      await expect(waitDurationSpinbutton(editorPanel, 'Minutes')).toHaveValue('10')
      await expect(waitDurationSpinbutton(editorPanel, 'Seconds')).toHaveValue('30')
      await closeStepEditorPanel(app)

      await saveWorkflow(app, workflowName)
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })
})
