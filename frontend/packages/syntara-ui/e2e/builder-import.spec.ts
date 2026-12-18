import { writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { test, expect } from './fixtures'
import {
  buildUniqueName,
  createBasicWorkflowViaApi,
  deleteWorkflow,
  openWorkflowInBuilder,
  startWorkflowWithTrigger,
} from './helpers/workflows'

function createImportFile(name: string): string {
  const definition = {
    schema_version: '2.1.0',
    name,
    description: 'Imported workflow description',
    triggers: [{ id: 'trigger_1', type: 'manual_trigger', name: 'Manual trigger', parameters: {} }],
    nodes: [
      {
        id: 'node_1',
        type: 'script_python',
        name: 'Imported step',
        parameters: { code: 'print("imported")' },
      },
    ],
    edges: [{ from: 'trigger_1', to: 'node_1' }],
  }
  const filePath = join(tmpdir(), `${basename(name)}.json`)
  writeFileSync(filePath, JSON.stringify(definition))
  return filePath
}

test('import into current workflow overwrites canvas and saves', async ({ app }) => {
  const workflowName = buildUniqueName('e2e-import-current')
  const importName = buildUniqueName('e2e-imported-current')
  const { id } = await createBasicWorkflowViaApi(app, workflowName, 'Original action')
  const importFile = createImportFile(importName)

  try {
    await openWorkflowInBuilder(app, workflowName, id)
    const originalUrl = app.url()

    const kebab = app.getByRole('button', { name: 'Workflow actions' })
    await kebab.click()
    await app.getByRole('menuitem', { name: 'Import workflow' }).click()

    const fileInput = app.locator('input[type="file"][accept=".json"]')
    await fileInput.setInputFiles(importFile)

    const dialog = app.getByRole('dialog', { name: 'Import workflow?' })
    await expect(dialog).toBeVisible()

    await dialog.getByRole('radio', { name: /Import into current workflow/ }).click()
    await dialog.getByRole('button', { name: 'Import workflow' }).click()
    await expect(dialog).not.toBeVisible()

    expect(app.url()).toBe(originalUrl)
  } finally {
    await deleteWorkflow(app, workflowName)
    unlinkSync(importFile)
  }
})

test('no confirmation modal when importing into a new workflow', async ({ app }) => {
  const importName = buildUniqueName('e2e-import-direct')
  const importFile = createImportFile(importName)

  try {
    await startWorkflowWithTrigger(app)

    const kebab = app.getByRole('button', { name: 'Workflow actions' })
    await kebab.click()
    await app.getByRole('menuitem', { name: 'Import workflow' }).click()

    const fileInput = app.locator('input[type="file"][accept=".json"]')
    await fileInput.setInputFiles(importFile)

    const dialog = app.getByRole('dialog', { name: 'Import workflow?' })
    await expect(dialog).not.toBeVisible({ timeout: 2000 })
  } finally {
    unlinkSync(importFile)
  }
})
