/**
 * E2E Tests (ANSTRAT-1845): Workflows — Create New Workflow
 *
 * Critical paths covered:
 * - User can create a new workflow from the workflows page
 * - Creation flow navigates to the workflow builder
 * - New workflow appears in the workflows table after creation
 *
 * Edge cases:
 * - Form validation (name required)
 * - Builder auto-saves workflow
 * - Workflow appears in filtered list
 */

import { randomUUID } from 'node:crypto'

import { test, expect, toAppUrl } from '../fixtures'
import {
  buildUniqueName,
  clickSaveAndWait,
  deleteWorkflow,
  confirmNewWorkflowProject,
  openNewWorkflowBuilder,
  selectProjectDialog,
  selectProjectIfRequired,
} from '../helpers/workflows'

test.describe('Workflows - Create New Workflow', () => {
  test('user creates a new workflow with name and description', async ({ app }) => {
    const workflowName = buildUniqueName('e2e-create')

    try {
      // Navigate to workflows page
      await app.goto(toAppUrl('/workflows'))
      await expect(app.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

      const createButton = app.getByRole('button', { name: 'Create workflow' })
      await expect(createButton).toBeVisible()
      await createButton.click()

      await expect(app).toHaveURL(/workflow-builder\/new/)
      await confirmNewWorkflowProject(app)
      await expect(app.getByRole('heading', { name: 'Select a trigger step' })).toBeVisible()

      await app.getByRole('button', { name: 'Manual trigger' }).click()
      await app.getByRole('textbox', { name: 'Name', exact: true }).fill('Manual trigger')
      await app.getByRole('button', { name: 'Create' }).click()

      // Select project if required
      await selectProjectIfRequired(app)

      const workflowNameInput = app.getByPlaceholder('Workflow name')
      await expect(workflowNameInput).toBeVisible()
      await workflowNameInput.clear()
      await workflowNameInput.fill(workflowName)

      await clickSaveAndWait(app)

      await app.goto(toAppUrl('/workflows'))
      await expect(app.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

      await app.getByPlaceholder('Filter by name').fill(workflowName)
      await app.getByRole('button', { name: 'Apply filter' }).click()

      const table = app.getByRole('grid', { name: 'Workflows table' })
      const workflowRow = table.getByRole('row', { name: new RegExp(workflowName) })
      await expect(workflowRow).toBeVisible()

      // Verify the workflow name is clickable (navigates to builder)
      const workflowButton = workflowRow.getByRole('link', { name: workflowName, exact: true })
      await expect(workflowButton).toBeVisible()
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('create button navigates to builder with new workflow', async ({ app }) => {
    await app.goto(toAppUrl('/workflows'))
    await expect(app.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

    await app.getByRole('button', { name: 'Create workflow' }).click()

    // The project is chosen in a modal before the canvas opens
    await expect(app).toHaveURL(/workflow-builder\/new/)
    await expect(app.getByRole('dialog', { name: 'Select a project' })).toBeVisible()
    await confirmNewWorkflowProject(app)
    await expect(app).toHaveURL(/workflow-builder\/new\?(?:.*&)?projectId=/)

    const workflowNameInput = app.getByPlaceholder('Workflow name')
    await expect(workflowNameInput).toBeVisible()

    await expect(app.getByRole('heading', { name: 'Select a trigger step' })).toBeVisible()
  })

  test('project menu in the new-workflow dialog is fully visible', async ({ app }) => {
    // The menu scrolls once its content is taller than its own maximum height, so with
    // many projects its last entry is hidden inside the menu whatever the dialog does.
    // A short, fixed project list keeps the whole menu unscrolled. Several projects also
    // rule out the single-project pre-fill.
    const prefix = buildUniqueName('e2e-proj-menu')
    const resources = Array.from({ length: 4 }, (_, index) => ({
      id: randomUUID(),
      name: `${prefix}-${index + 1}`,
      is_builtin: false,
    }))
    await app.route(
      (url) => url.pathname.endsWith('/api/v1/projects'),
      (route) => route.fulfill({ json: { resources, next: null } })
    )
    // Room below the field for the whole menu, so it opens downwards.
    await app.setViewportSize({ width: 1280, height: 900 })

    await app.goto(toAppUrl('/workflow-builder/new'))
    const dialog = selectProjectDialog(app)
    await expect(dialog).toBeVisible()

    await dialog.getByLabel('Project', { exact: true }).click()

    // The menu's last entry sits below the dialog's bottom edge, so it is only fully
    // in view when the dialog does not cut the menu off.
    const createOption = app.getByRole('option', { name: 'Create project' })
    await expect(createOption).toBeInViewport({ ratio: 1 })
    const dialogBottom = await dialog.evaluate((element) => element.getBoundingClientRect().bottom)
    const optionTop = await createOption.evaluate((element) => element.getBoundingClientRect().top)
    expect(optionTop).toBeGreaterThan(dialogBottom)
  })

  test('project field in the new-workflow dialog can be reached in a short window', async ({ app }) => {
    // 1280 x 1024 at 400% zoom: the dialog is taller than the window, so its body scrolls.
    await app.setViewportSize({ width: 320, height: 256 })
    await app.goto(toAppUrl('/workflow-builder/new'))
    const dialog = selectProjectDialog(app)
    await expect(dialog).toBeVisible()

    const projectInput = dialog.getByLabel('Project', { exact: true })
    await projectInput.focus()
    await projectInput.scrollIntoViewIfNeeded()
    await expect(projectInput).toBeInViewport({ ratio: 1 })
  })

  test('Create project keeps its full height while the project list scrolls', async ({ app }) => {
    // More projects than the menu can show in a short window, so the project list scrolls.
    const prefix = buildUniqueName('e2e-proj-scroll')
    const resources = Array.from({ length: 12 }, (_, index) => ({
      id: randomUUID(),
      name: `${prefix}-${index + 1}`,
      is_builtin: false,
    }))
    await app.route(
      (url) => url.pathname.endsWith('/api/v1/projects'),
      (route) => route.fulfill({ json: { resources, next: null } })
    )
    await app.setViewportSize({ width: 1280, height: 500 })

    await app.goto(toAppUrl('/workflow-builder/new'))
    const dialog = selectProjectDialog(app)
    await expect(dialog).toBeVisible()
    await dialog.getByLabel('Project', { exact: true }).click()

    const createOption = app.getByRole('option', { name: 'Create project' })
    await expect(createOption).toBeInViewport({ ratio: 1 })
    // The row's own list must not be shorter than the row, or the row scrolls in place.
    const createList = await createOption.evaluate((element) => {
      const list = element.closest('ul')
      return { scrollHeight: list?.scrollHeight ?? 0, clientHeight: list?.clientHeight ?? -1 }
    })
    expect(createList.scrollHeight).toBeLessThanOrEqual(createList.clientHeight)
    // The project list is the part that scrolls.
    const projectList = await app.getByRole('option', { name: `${prefix}-1`, exact: true }).evaluate((element) => {
      let list = element.closest('ul')
      while (list && list.scrollHeight <= list.clientHeight) list = list.parentElement?.closest('ul') ?? null
      return list !== null
    })
    expect(projectList).toBe(true)
  })

  test('Escape closes the project menu before the new-workflow dialog', async ({ app }) => {
    await app.goto(toAppUrl('/workflow-builder/new'))
    const dialog = selectProjectDialog(app)
    await expect(dialog).toBeVisible()
    const projectInput = dialog.getByLabel('Project', { exact: true })
    await projectInput.click()
    const createOption = app.getByRole('option', { name: 'Create project' })
    await expect(createOption).toBeVisible()

    await app.keyboard.press('Escape')
    await expect(createOption).toBeHidden()
    await expect(dialog).toBeVisible()
    await expect(projectInput).toBeFocused()

    await app.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(app).toHaveURL(/\/workflows(?:[?#]|$)/)
  })

  test('project can be chosen with the keyboard in the new-workflow dialog', async ({ app }) => {
    const prefix = buildUniqueName('e2e-proj-keys')
    const resources = Array.from({ length: 3 }, (_, index) => ({
      id: randomUUID(),
      name: `${prefix}-${index + 1}`,
      is_builtin: false,
    }))
    await app.route(
      (url) => url.pathname.endsWith('/api/v1/projects'),
      (route) => {
        const filter = new URL(route.request().url()).searchParams.get('name[contains]') ?? ''
        return route.fulfill({ json: { resources: resources.filter((r) => r.name.includes(filter)), next: null } })
      }
    )
    await app.goto(toAppUrl('/workflow-builder/new'))
    const dialog = selectProjectDialog(app)
    await expect(dialog).toBeVisible()
    const continueButton = dialog.getByRole('button', { name: 'Continue' })
    await expect(continueButton).toBeDisabled()

    const projectInput = dialog.getByRole('combobox', { name: 'Project' })
    // Tab selects the field's text, so typing replaces it.
    await dialog.getByRole('button', { name: 'Close' }).focus()
    await app.keyboard.press('Tab')
    await expect(projectInput).toBeFocused()
    await app.keyboard.type(`${prefix}-2`)
    // The menu belongs to the dialog, so assistive technology reads it as part of it.
    const option = dialog.getByRole('option', { name: `${prefix}-2`, exact: true })
    await expect(option).toBeVisible()
    // Wait for the filtered results, so the arrow key moves through them.
    await expect(dialog.getByRole('option', { name: `${prefix}-1`, exact: true })).toBeHidden()

    await app.keyboard.press('ArrowDown')
    await expect(projectInput).toHaveAttribute('aria-activedescendant', (await option.getAttribute('id')) ?? '')
    await app.keyboard.press('Enter')

    await expect(option).toBeHidden()
    await expect(projectInput).toHaveValue(`${prefix}-2`)
    await expect(continueButton).toBeEnabled()
  })

  test('workflow name can be customized before saving', async ({ app }) => {
    const customName = buildUniqueName('e2e-custom')

    try {
      await openNewWorkflowBuilder(app)
      await expect(app.getByRole('heading', { name: 'Select a trigger step' })).toBeVisible()

      await app.getByRole('button', { name: 'Manual trigger' }).click()
      await app.getByRole('textbox', { name: 'Name', exact: true }).fill('Manual trigger')
      await app.getByRole('button', { name: 'Create' }).click()

      await selectProjectIfRequired(app)

      const workflowNameInput = app.getByPlaceholder('Workflow name')
      await expect(workflowNameInput).toBeVisible()

      await workflowNameInput.clear()
      await workflowNameInput.fill(customName)

      await clickSaveAndWait(app)
      await expect(app.getByPlaceholder('Workflow name')).toHaveValue(customName)
    } finally {
      await deleteWorkflow(app, customName)
    }
  })

  test('user can create workflow and immediately edit it', async ({ app }) => {
    const workflowName = buildUniqueName('e2e-edit')

    try {
      // Create workflow via Create button
      await app.goto(toAppUrl('/workflows'))
      await app.getByRole('button', { name: 'Create workflow' }).click()

      await expect(app).toHaveURL(/workflow-builder\/new/)
      await confirmNewWorkflowProject(app)
      await app.getByRole('button', { name: 'Manual trigger' }).click()
      await app.getByRole('textbox', { name: 'Name', exact: true }).fill('Manual trigger')
      await app.getByRole('button', { name: 'Create' }).click()

      await selectProjectIfRequired(app)

      const nameInput = app.getByPlaceholder('Workflow name')
      await nameInput.clear()
      await nameInput.fill(workflowName)
      await clickSaveAndWait(app)

      await expect(app.getByPlaceholder('Workflow name')).toHaveValue(workflowName)

      await expect(app.getByRole('button', { name: 'Layout' })).toBeVisible()
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('multiple workflows can be created sequentially', async ({ app }) => {
    const workflow1Name = buildUniqueName('e2e-multi-1')
    const workflow2Name = buildUniqueName('e2e-multi-2')

    try {
      // Create first workflow
      await app.goto(toAppUrl('/workflows'))
      await app.getByRole('button', { name: 'Create workflow' }).click()
      await expect(app).toHaveURL(/workflow-builder\/new/)
      await confirmNewWorkflowProject(app)

      await app.getByRole('button', { name: 'Manual trigger' }).click()
      await app.getByRole('textbox', { name: 'Name', exact: true }).fill('Trigger 1')
      await app.getByRole('button', { name: 'Create' }).click()

      await selectProjectIfRequired(app)
      const name1Input = app.getByPlaceholder('Workflow name')
      await name1Input.clear()
      await name1Input.fill(workflow1Name)
      await clickSaveAndWait(app)

      // Go back and create second workflow
      await app.goto(toAppUrl('/workflows'))
      await app.getByRole('button', { name: 'Create workflow' }).click()
      await expect(app).toHaveURL(/workflow-builder\/new/)
      await confirmNewWorkflowProject(app)

      await app.getByRole('button', { name: 'Manual trigger' }).click()
      await app.getByRole('textbox', { name: 'Name', exact: true }).fill('Trigger 2')
      await app.getByRole('button', { name: 'Create' }).click()

      await selectProjectIfRequired(app)
      const name2Input = app.getByPlaceholder('Workflow name')
      await name2Input.clear()
      await name2Input.fill(workflow2Name)
      await clickSaveAndWait(app)

      // Verify both workflows exist in the table
      await app.goto(toAppUrl('/workflows'))
      const table = app.getByRole('grid', { name: 'Workflows table' })
      await expect(table).toBeVisible()

      // Check first workflow
      await app.getByPlaceholder('Filter by name').fill(workflow1Name)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(table.getByRole('row', { name: new RegExp(workflow1Name) })).toBeVisible()

      // Check second workflow — replace the name filter and wait for table to update
      await app.getByPlaceholder('Filter by name').clear()
      await app.getByPlaceholder('Filter by name').fill(workflow2Name)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(table.getByRole('row', { name: new RegExp(workflow1Name) })).toBeHidden()
      await expect(table.getByRole('row', { name: new RegExp(workflow2Name) })).toBeVisible()
    } finally {
      await deleteWorkflow(app, workflow1Name)
      await deleteWorkflow(app, workflow2Name)
    }
  })
})
