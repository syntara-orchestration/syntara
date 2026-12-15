import { type Locator } from '@playwright/test'

import { type Page } from '../fixtures'

export function workflowsListHeaderImportButton(page: Page): Locator {
  return page.getByTestId('page-header').getByRole('button', { name: 'Import workflow' })
}

/** Opens Import workflow from the list page (header toolbar, or empty state when the toolbar hides it). */
export async function openWorkflowsImportDialog(page: Page): Promise<void> {
  const headerImport = workflowsListHeaderImportButton(page)
  if (await headerImport.isVisible()) {
    await headerImport.click()
    return
  }
  await page.getByRole('button', { name: 'Import workflow' }).click()
}
