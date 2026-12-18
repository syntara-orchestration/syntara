/**
 * E2E: New workflow / import project pickers exclude built-in @pr-check
 *
 * Mock seed data includes both `built-in` (p-builtin) and `default` (p-001).
 * Verifies list pages still offer built-in while creation pickers do not.
 */

import { test, expect, toAppUrl, type Page } from './fixtures'
import { buildUniqueName } from './helpers/workflows'
import { createProjectViaApi, deleteProjectViaApi } from './utils/api'

const BUILTIN_PROJECT_ID = 'p-builtin'

async function openProjectDropdown(app: Page): Promise<void> {
  const projectInput = app.getByLabel('Project')
  await expect(projectInput).toBeVisible({ timeout: 15_000 })
  await projectInput.click()
}

/** Seed a favorited built-in project as if the user starred it on the Workflows page. */
async function seedFavoritedBuiltinProject(app: Page): Promise<void> {
  await app.addInitScript((builtinId: string) => {
    const key = 'syntara-selected-project'
    const existing = localStorage.getItem(key)
    const parsed = existing ? (JSON.parse(existing) as { state?: { favoriteProjectIds?: string[] } }) : null
    const favoriteProjectIds = parsed?.state?.favoriteProjectIds ?? []
    const next = {
      state: {
        selectedProjectId: null,
        selectedProjectName: null,
        favoriteProjectIds: favoriteProjectIds.includes(builtinId)
          ? favoriteProjectIds
          : [...favoriteProjectIds, builtinId],
      },
      version: 1,
    }
    localStorage.setItem(key, JSON.stringify(next))
  }, BUILTIN_PROJECT_ID)
}

test.describe('New workflow project picker @pr-check', () => {
  test('workflows switcher lists built-in; new-workflow picker excludes it from list, search, and favorites', async ({
    app,
  }) => {
    const customProjectName = buildUniqueName('e2e-wf-proj')
    const customProject = await createProjectViaApi(app, customProjectName)

    try {
      await seedFavoritedBuiltinProject(app)
      await app.goto(toAppUrl('/workflows'))

      await openProjectDropdown(app)
      const workflowsProjectList = app.getByRole('listbox')
      await expect(workflowsProjectList.getByRole('option', { name: /^built-in(\s|$)/ })).toBeVisible()
      await expect(
        workflowsProjectList.getByRole('option', { name: new RegExp(`^${customProjectName}(\\s|$)`) }),
      ).toBeVisible()
      await app.keyboard.press('Escape')

      await app.getByRole('link', { name: 'Create workflow' }).click()
      await expect(app).toHaveURL(/workflow-builder\/new/)

      await openProjectDropdown(app)
      await expect(app.getByRole('option', { name: /^built-in(\s|$)/ })).toHaveCount(0)
      await expect(app.getByRole('heading', { name: 'Favorites' })).toHaveCount(0)

      const regularOption = app.getByRole('option', { name: new RegExp(`^${customProjectName}(\\s|$)`) })
      await expect(regularOption).toBeVisible()
      await regularOption.click()
      await expect(app.getByLabel('Project')).toHaveValue(new RegExp(customProjectName))

      await openProjectDropdown(app)
      await app.getByLabel('Project').fill('built-in')
      await expect(app.getByText(/No results found for "built-in"/i)).toBeVisible({ timeout: 5_000 })
      await expect(app.getByRole('option', { name: /^built-in(\s|$)/ })).toHaveCount(0)
    } finally {
      if (customProject.id) {
        await deleteProjectViaApi(app, customProject.id)
      }
    }
  })
})
