/**
 * E2E Tests: Webhook (API) Trigger Form
 *
 * Critical paths covered:
 * - Webhook URL preview updates dynamically as the path is typed
 * - Selecting a global account for a project workflow
 * - Creating a workflow without a path and normalizing paths on submit
 * - Form validation rejects invalid path characters with descriptive errors
 */

import { test, expect, toAppUrl } from './fixtures'
import { addWebhookTrigger } from './helpers/v2-steps'
import {
  buildUniqueName,
  clickAddConnectedStep,
  clickSaveAndWait,
  closeStepEditorPanel,
  deleteWorkflow,
  fillCodeEditor,
  selectProjectIfRequired,
  expectCanvasStepTitleVisible,
} from './helpers/workflows'
import { apiRequest, createServiceAccountViaApi, deleteServiceAccountViaApi, ensureProject } from './utils/api'

test.describe('Webhook Trigger', () => {
  test('webhook form shows URL preview that updates with path input', async ({ app }) => {
    await app.goto(toAppUrl('/workflow-builder/new'))

    // Wait for trigger selection and select Webhook trigger
    await expect(app.getByRole('heading', { name: /select a trigger step/i })).toBeVisible({ timeout: 10_000 })
    await app.getByRole('button', { name: 'Webhook trigger', exact: true }).click()

    // Type a path
    await app.getByRole('textbox', { name: 'Webhook path' }).fill('github-push')

    // Verify the inline ClipboardCopy input shows the URL with the path
    const urlInput = app.getByLabel('Webhook URL').getByRole('textbox')
    await expect(urlInput).toHaveValue(/github-push/)

    // Change the path and verify URL reflects the change
    await app.getByRole('textbox', { name: 'Webhook path' }).fill('slack-events')
    await expect(urlInput).toHaveValue(/slack-events/)
    await expect(urlInput).not.toHaveValue(/github-push/)
  })

  test('selects a global account for a project workflow', async ({ app }) => {
    const name = buildUniqueName('global-webhook')
    const response = await apiRequest(app, 'post', '/service_accounts', { data: { name } })
    expect(response.status()).toBe(201)
    const account = (await response.json()) as { id: string; project_id: string | null }
    try {
      expect(account.project_id).toBeNull()
      const project = await ensureProject(app)
      await app.goto(toAppUrl('/workflow-builder/new'))
      await selectProjectIfRequired(app, project?.name)
      await addWebhookTrigger(app, 'Global caller', 'global-caller', name)
      await expectCanvasStepTitleVisible(app, 'Global caller')
    } finally {
      await deleteServiceAccountViaApi(app, account.id)
    }
  })

  test('webhook form allows creation without path', async ({ app }) => {
    const sa = await createServiceAccountViaApi(app, buildUniqueName('sa-webhook'))

    try {
      await app.goto(toAppUrl('/workflow-builder/new'))

      await expect(app.getByRole('heading', { name: /select a trigger step/i })).toBeVisible({ timeout: 10_000 })
      await app.getByRole('button', { name: 'Webhook trigger', exact: true }).click()

      // Clear the auto-generated path — trigger fields are optional by design
      await app.getByRole('textbox', { name: 'Webhook path' }).clear()

      // Select a service account (required). Filter by text to distinguish the SA toggle
      // from the FormLabelWithHelp icon button (both match /authorized service accounts/i).
      // The filter also implicitly waits for the loading spinner to clear.
      const saToggle = app
        .getByRole('button', { name: /authorized service accounts/i })
        .filter({ hasText: /select service accounts/i })
      await expect(saToggle).toBeVisible({ timeout: 30_000 })
      await saToggle.click()
      // PF v6 SelectOption with hasCheckbox renders <li role="menuitem">, NOT role="option".
      await app.getByRole('listbox').getByRole('menuitem').filter({ hasText: sa.name }).click()
      await app.keyboard.press('Escape')

      await app.getByRole('button', { name: 'Create' }).click()

      // Trigger is created and appears on the canvas (form closes)
      await expect(app.getByRole('button', { name: 'Create' })).not.toBeAttached({ timeout: 10_000 })
      // Unnamed webhook uses default base name "Trigger" (type is the subtitle).
      await expectCanvasStepTitleVisible(app, 'Trigger')
    } finally {
      await deleteServiceAccountViaApi(app, sa.id)
    }
  })

  test('webhook form validates invalid path characters', async ({ app }) => {
    await app.goto(toAppUrl('/workflow-builder/new'))

    await expect(app.getByRole('heading', { name: /select a trigger step/i })).toBeVisible({ timeout: 10_000 })
    await app.getByRole('button', { name: 'Webhook trigger', exact: true }).click()

    // Enter invalid characters
    await app.getByRole('textbox', { name: 'Webhook path' }).fill('invalid path!@#')
    await app.getByRole('button', { name: 'Create' }).click()

    // Verify validation error
    await expect(
      app.getByText(
        'Path must start and end with a letter or number, and contain only lowercase letters, numbers, hyphens, and underscores'
      )
    ).toBeVisible()
  })

  test('webhook form normalizes path on submit', async ({ app }) => {
    const workflowName = buildUniqueName('e2e-webhook-norm')

    const project = await ensureProject(app)
    const sa = await createServiceAccountViaApi(app, buildUniqueName('sa-webhook'))
    await app.goto(toAppUrl('/workflow-builder/new'))

    try {
      // Add webhook trigger with leading slash and mixed case
      await addWebhookTrigger(app, 'Normalized Webhook', '/Jira-Updates', sa.name)

      // Add a connected script action so workflow can be saved
      const panel = await clickAddConnectedStep(app)
      await panel.getByRole('button', { name: 'Action', exact: true }).click()
      await panel.getByRole('button', { name: 'Python Script', exact: true }).click()
      await app.getByRole('textbox', { name: 'Name', exact: true }).fill('Action')
      await fillCodeEditor(app, { value: 'print("ok")' })
      await app.getByRole('button', { name: 'Create' }).click()
      await closeStepEditorPanel(app)

      // Save and verify canvas shows normalized path (lowercase, no leading slash)
      // Pin the workflow to the service account's own project. `ensureProject`
      // puts the account in `default`, but an unnamed `selectProjectIfRequired`
      // picks whichever project the dropdown lists first — and the backend
      // rejects the save with "Service account(s) not found in this project"
      // whenever those differ. The weak URL guard used to hide that 422.
      await selectProjectIfRequired(app, project?.name)
      await app.getByPlaceholder('Workflow name').fill(workflowName)
      await clickSaveAndWait(app)

      const triggerNode = app
        .locator('[role="group"][aria-roledescription="node"]')
        .filter({ hasText: 'Webhook: /jira-updates' })
      await expect(triggerNode).toBeVisible({ timeout: 5_000 })
    } finally {
      await deleteWorkflow(app, workflowName)
      await deleteServiceAccountViaApi(app, sa.id)
    }
  })
})
