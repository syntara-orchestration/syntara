import { expect, type Page } from '../fixtures'

export async function closeStepEditorPanel(page: Page) {
  const cancelEditButton = page.getByRole('button', { name: 'Cancel without saving' })
  if ((await cancelEditButton.count()) > 0) {
    await expect(cancelEditButton).toBeVisible()
    await cancelEditButton.click()
    await expect(cancelEditButton).toHaveCount(0, { timeout: 10000 })
    return
  }
  const cancelAddButton = page.getByRole('button', { name: 'Cancel step creation' })
  if ((await cancelAddButton.count()) > 0) {
    await expect(cancelAddButton).toBeVisible()
    await cancelAddButton.click()
    await expect(cancelAddButton).toHaveCount(0, { timeout: 10000 })
    return
  }
  const drawer = page.getByRole('dialog').or(page.locator('[class*="drawer"]'))
  const closeButton = drawer.getByRole('button', { name: 'Close step editor' })
  if ((await closeButton.count()) > 0) {
    await expect(closeButton).toBeVisible()
    await closeButton.click()
    await expect(closeButton).toHaveCount(0, { timeout: 10000 })
  }
}

async function waitForBuilderIdle(page: Page) {
  await expect(page.locator('.pf-v6-c-alert-group [data-ouia-component-type="PF6/Alert"]'))
    .toHaveCount(0, { timeout: 5000 })
    .catch(() => {})
  await expect(page.getByLabel('Loading'))
    .toHaveCount(0, { timeout: 10000 })
    .catch(() => {})
}

/** Click Create/Update, wait for the editor to close, optionally assert the step on canvas. */
export async function saveAndCloseStepForm(page: Page, isUpdate = false, stepName?: string) {
  const buttonName = isUpdate ? 'Update' : 'Create'
  const detachTimeout = isUpdate ? 45_000 : 15_000
  const panel = page.getByTestId('step-editor-panel')
  const saveButton = page.getByRole('button', { name: buttonName, exact: true })
  await expect(saveButton).toBeEnabled()
  await saveButton.click()

  if (isUpdate) {
    // Editor overlay unmounts after submit; toolbar Cancel detaches before animations finish.
    await expect(page.getByRole('button', { name: 'Cancel without saving' })).toHaveCount(0, {
      timeout: detachTimeout,
    })
  } else {
    await expect(saveButton).not.toBeAttached({ timeout: detachTimeout })
  }

  await waitForBuilderIdle(page)
  if (await panel.isVisible().catch(() => false)) {
    await closeStepEditorPanel(page)
  }

  if (stepName) {
    await expect(page.locator('[role="group"][aria-roledescription="node"]').filter({ hasText: stepName })).toBeVisible(
      {
        timeout: 10000,
      }
    )
  }
}
