import { test, expect, toAppUrl, type Page } from './fixtures'
import { APP_TITLE } from './helpers/appTitle'
import { filterChipGroup } from './helpers/patternfly'
import { buildUniqueName, createBasicWorkflowViaApi, deleteWorkflow, openWorkflowInBuilder } from './helpers/workflows'
import { createWorkflowViaApi, deleteWorkflowViaApi } from './seeds/resources'

test('workflows page toolbar shows Import workflow before Create workflow', async ({ app }) => {
  await app.goto(toAppUrl('/workflows'))
  await expect(app.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

  const createLink = app.getByRole('link', { name: 'Create workflow' })
  const importButton = app.getByTestId('page-header').getByRole('button', { name: 'Import workflow' })

  await expect(createLink).toBeVisible()
  await expect(importButton).toBeVisible()

  // Import (secondary) appears to the left of Create (primary) per PF convention
  const importBox = await importButton.boundingBox()
  const createBox = await createLink.boundingBox()
  expect(importBox?.x).toBeLessThan(createBox?.x ?? Infinity)
})

test('workflows table renders data rows', async ({ app }) => {
  await app.goto(toAppUrl('/workflows'))
  await expect(app.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()
  await expect(app).toHaveTitle(`Workflows | ${APP_TITLE}`)
  const workflowsTable = app.getByRole('grid', { name: 'Workflows table' })
  await expect(workflowsTable).toBeVisible()
  const pagination = app.getByText(/\d+\s*-\s*\d+\s+of\s+(\d+)/)
  await expect(pagination).toBeVisible()
  const total = Number((await pagination.textContent())?.match(/of\s+(\d+)/)?.[1] ?? '0')
  expect(total, 'No workflows in table to assert row visibility').toBeGreaterThan(0)
  // Kebab aria-label is stable when row accessible names are not (grouped table + Truncate).
  // PatternFly expandable tables wrap each row in its own tbody, so positional
  // selectors like "tbody tr:first-child" match multiple elements. Filter to
  // visible elements (`:visible`) and assert at least one is present — this is
  // stronger than not.toHaveCount(0) which only checks DOM presence.
  await expect(workflowsTable.getByLabel(/^Actions for /).locator(':visible')).not.toHaveCount(0)
})

for (const term of ['9e9248', 'Infinity']) {
  test(`workflow name filter preserves ${term} across reloads and shared URLs`, async ({ app, context }) => {
    const prefix = buildUniqueName('e2e-workflow').replaceAll(term, '')
    const workflowName = `${prefix}-${term}`
    const controlName = `${prefix}-control`
    const workflowIds: string[] = []

    const workflowLink = (page: Page, name: string) =>
      page.getByRole('grid', { name: 'Workflows table' }).getByRole('link', { name, exact: true })

    async function expectFilteredWorkflows(page: Page) {
      await expect(filterChipGroup(page, 'Name').getByText(term, { exact: true })).toBeVisible()
      await expect(workflowLink(page, workflowName)).toBeVisible()
      await expect(workflowLink(page, controlName)).toHaveCount(0)
    }

    try {
      for (const name of [workflowName, controlName]) {
        const { id } = await createWorkflowViaApi(app, { name })
        workflowIds.push(id)
      }

      await app.goto(toAppUrl('/workflows'))
      const nameInput = app.getByPlaceholder('Filter by name')
      const applyFilter = app.getByRole('button', { name: 'Apply filter' })

      // Narrow to the fixtures first so both rows are visible on a populated backend.
      await nameInput.fill(prefix)
      await applyFilter.click()
      await expect(workflowLink(app, workflowName)).toBeVisible()
      await expect(workflowLink(app, controlName)).toBeVisible()

      await nameInput.fill(term)
      await applyFilter.click()
      await expectFilteredWorkflows(app)

      const sharedUrl = app.url()
      expect(new URL(sharedUrl).searchParams.get('name[contains]')).toBe(term)

      await app.reload()
      await expect(app).toHaveURL(sharedUrl)
      await expectFilteredWorkflows(app)

      const recipient = await context.newPage()
      try {
        await recipient.goto(sharedUrl)
        await expect(recipient).toHaveURL(sharedUrl)
        await expectFilteredWorkflows(recipient)
      } finally {
        await recipient.close()
      }
    } finally {
      for (const id of workflowIds) {
        await deleteWorkflowViaApi(app, id)
      }
    }
  })
}

test('user searches, views, and deletes a workflow', async ({ app }) => {
  test.setTimeout(90_000)
  // Arrange - Create a workflow to manage
  const workflowName = buildUniqueName('e2e-workflow')
  const otherWorkflowName = buildUniqueName('e2e-workflow-control')

  try {
    await createBasicWorkflowViaApi(app, workflowName, 'Manage workflow')
    await createBasicWorkflowViaApi(app, otherWorkflowName, 'Control workflow')
    // Act - Filter for the target workflow by its unique suffix
    await app.goto(toAppUrl('/workflows'))
    const searchTerm = workflowName.slice(-6)
    await app.getByPlaceholder('Filter by name').fill(searchTerm)
    await app.getByRole('button', { name: 'Apply filter' }).click()
    const targetRow = app.getByRole('row', { name: new RegExp(workflowName) })
    await expect(targetRow).toBeVisible()

    // Act - View details via the workflow button
    await targetRow.getByRole('link', { name: workflowName, exact: true }).click()

    // Assert - Builder shows the expected workflow
    await expect(app.getByPlaceholder('Workflow name')).toHaveValue(workflowName)

    // Act - Delete the workflow from the list
    await app.goto(toAppUrl('/workflows'))
    await app.getByPlaceholder('Filter by name').fill(searchTerm)
    await app.getByRole('button', { name: 'Apply filter' }).click()
    const deleteRow = app.getByRole('row', { name: new RegExp(workflowName) })
    await expect(deleteRow).toBeVisible()
    await deleteRow.getByRole('button', { name: /Actions|Kebab toggle/i }).click({ force: true })
    await app.getByRole('menuitem', { name: 'Delete workflow' }).click()
    await app.getByRole('checkbox', { name: /I understand this workflow/i }).check()
    await app.getByRole('button', { name: 'Delete workflow' }).click()

    // Assert - Workflow no longer appears
    await app.getByPlaceholder('Filter by name').fill(workflowName)
    await app.getByRole('button', { name: 'Apply filter' }).click()
    await expect(app.getByRole('row', { name: new RegExp(workflowName) })).toHaveCount(0)
  } finally {
    for (const name of [otherWorkflowName, workflowName]) {
      await deleteWorkflow(app, name)
    }
  }
})

test('duplicates workflow from builder toolbar kebab menu', async ({ app }) => {
  const workflowName = buildUniqueName('duplicate-source')
  let duplicatedWorkflowName: string | undefined

  try {
    // Create a workflow with a descriptive step
    const { id } = await createBasicWorkflowViaApi(app, workflowName, 'Original Step')

    // Open in builder
    await openWorkflowInBuilder(app, workflowName, id)

    // Open kebab menu and click Duplicate
    await app.getByLabel('Workflow actions').click()
    await app.getByRole('menuitem', { name: /Duplicate workflow/i }).click()

    // Verify success alert appears
    const successAlert = app.getByText('Workflow duplicated')
    await expect(successAlert).toBeVisible({ timeout: 10_000 })

    // Extract duplicated workflow name from the alert (format: "Created \"<name>\"")
    const alertDescription = app.getByText(/Created ".*"/)
    await expect(alertDescription).toBeVisible()
    const alertText = await alertDescription.textContent()
    const match = alertText?.match(/Created "(.+)"/)
    expect(match).toBeTruthy()
    duplicatedWorkflowName = match?.[1]
    expect(duplicatedWorkflowName).toMatch(new RegExp(`${workflowName} - duplicate-[a-z0-9]+`))

    // Click "Open workflow" link in alert
    const openWorkflowLink = app.getByRole('button', { name: 'Open workflow' })
    await expect(openWorkflowLink).toBeVisible()
    await openWorkflowLink.click()

    // Verify duplicated workflow opens in builder with correct name
    await expect(app.getByPlaceholder('Workflow name')).toHaveValue(duplicatedWorkflowName!, { timeout: 15_000 })

    // Verify the step was duplicated (ReactFlow canvas node)
    await expect(app.getByText('Original Step')).toBeVisible()

    // Verify duplicated workflow appears in workflows list
    await app.goto(toAppUrl('/workflows'))
    await app.getByPlaceholder('Filter by name').fill(duplicatedWorkflowName!)
    await app.getByRole('button', { name: 'Apply filter' }).click()
    await expect(app.getByRole('link', { name: duplicatedWorkflowName, exact: true })).toBeVisible()
  } finally {
    await deleteWorkflow(app, workflowName)
    if (duplicatedWorkflowName) {
      await deleteWorkflow(app, duplicatedWorkflowName)
    }
  }
})
