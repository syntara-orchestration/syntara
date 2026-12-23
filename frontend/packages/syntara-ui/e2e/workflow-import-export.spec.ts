import fs from 'node:fs/promises'

import type { Locator } from '@playwright/test'
import type { V2WorkflowDefinition } from '@syntara/contracts'

import { type Page } from './fixtures'
import { test, expect } from './fixtures'
import { clickStep } from './helpers/canvas-interaction'
import { deleteCredentialByName, isCredentialsResponse } from './helpers/credentials'
import { navigateViaSidebar } from './helpers/navigation'
import { confirmNewWorkflowProject } from './helpers/project-selection'
import {
  buildUniqueName,
  createBasicWorkflowViaApi,
  deleteWorkflow,
  clickAddConnectedStep,
  selectProjectIfRequired,
  selectFirstProject,
  closeStepEditorPanel,
  startWorkflowWithTrigger,
  saveWorkflow,
  verifyStepVisible,
  waitForUIReady,
} from './helpers/workflows'
import { openWorkflowsImportDialog } from './helpers/workflows-list-page'
import { createCredentialViaApi, ensureProject } from './utils/api'

async function downloadAndParseWorkflow(
  page: Page,
  downloadTrigger: () => Promise<void>
): Promise<V2WorkflowDefinition> {
  const downloadPromise = page.waitForEvent('download')
  await downloadTrigger()
  const download = await downloadPromise
  const filePath = await download.path()
  if (!filePath) throw new Error('Download failed: no path returned')
  const content = await fs.readFile(filePath, 'utf-8')
  return JSON.parse(content) as V2WorkflowDefinition
}

async function uploadWorkflowFile(fileInput: Locator, workflowDef: V2WorkflowDefinition): Promise<void> {
  const buffer = Buffer.from(JSON.stringify(workflowDef, null, 2))
  await fileInput.setInputFiles({
    name: 'workflow.json',
    mimeType: 'application/json',
    buffer,
  })
}

async function exportFromWorkflowsList(app: Page, workflowName: string): Promise<V2WorkflowDefinition> {
  await navigateViaSidebar(app, 'Workflows', '/workflows')
  await app.getByPlaceholder('Filter by name').fill(workflowName)
  await app.getByRole('button', { name: 'Apply filter' }).click()

  return downloadAndParseWorkflow(app, async () => {
    const row = app.getByRole('row', { name: new RegExp(workflowName) })
    await row.getByRole('button', { name: /Kebab toggle|Actions/i }).click({ force: true })
    await app.getByRole('menuitem', { name: 'Export workflow' }).click()
  })
}

async function importFromWorkflowsList(
  app: Page,
  workflowDef: V2WorkflowDefinition,
  workflowName: string
): Promise<void> {
  await ensureProject(app)
  await selectFirstProject(app)
  // PF6 alert toasts and loading overlays from the project-selector transition can
  // intercept pointer events, silently swallowing the 'Import workflow' click.
  await waitForUIReady(app)

  await openWorkflowsImportDialog(app)
  const dialog = app.getByRole('dialog')
  await expect(dialog).toBeVisible()

  const fileInput = app.locator('input[type="file"]')
  await uploadWorkflowFile(fileInput, workflowDef)
  await dialog.getByLabel(/Workflow name/i).fill(workflowName)

  // If the dialog still shows "Select a project" (the page-level project
  // context did not propagate), pick one inside the dialog. Options are
  // API-loaded and can lag behind the menu opening under parallel load, so
  // retry the open-and-pick sequence instead of a single fixed wait.
  const dialogProjectInput = dialog.getByPlaceholder('Select a project')
  if ((await dialogProjectInput.count()) > 0 && (await dialogProjectInput.isVisible())) {
    await expect(async () => {
      const realOptions = app.getByRole('option').filter({ hasNotText: /Create project|View more/ })
      if ((await realOptions.count()) === 0) {
        await dialogProjectInput.click()
      }
      await realOptions.waitFor({ state: 'visible', timeout: 3_000 })
      const [realOption] = await realOptions.all()
      await realOption.click()
    }).toPass({ timeout: 30_000 })
  }

  await dialog.getByRole('button', { name: /^Import workflow$/i }).click()

  await expect(dialog).not.toBeVisible({ timeout: 15_000 })
}

test.describe('Workflow Import/Export', () => {
  test('exports and re-imports a workflow with equivalent structure', async ({ app }) => {
    const workflowName = buildUniqueName('roundtrip')
    const reimportedName = `${workflowName}-reimported`

    try {
      await createBasicWorkflowViaApi(app, workflowName, 'Test action')
      const exportedDef = await exportFromWorkflowsList(app, workflowName)

      expect(Array.isArray(exportedDef.triggers)).toBe(true)
      expect(Array.isArray(exportedDef.nodes)).toBe(true)
      expect(Array.isArray(exportedDef.edges)).toBe(true)

      await importFromWorkflowsList(app, exportedDef, reimportedName)

      await app.getByRole('link', { name: reimportedName, exact: true }).click()
      await expect(app.getByPlaceholder('Workflow name')).toHaveValue(reimportedName)

      const reexportedDef = await downloadAndParseWorkflow(app, async () => {
        await app.getByLabel('Workflow actions').click()
        await app.getByRole('menuitem', { name: 'Export workflow' }).click()
      })

      // Canvas layout positions are assigned on builder open; ignore them for structure equality.
      const withoutPositions = <T extends Record<string, unknown>>(steps: T[]) =>
        steps.map((step) => {
          const copy = { ...step }
          delete copy.position
          return copy
        })
      expect(withoutPositions(reexportedDef.triggers ?? [])).toEqual(withoutPositions(exportedDef.triggers ?? []))
      expect(withoutPositions(reexportedDef.nodes ?? [])).toEqual(withoutPositions(exportedDef.nodes ?? []))
      expect(reexportedDef.edges).toEqual(exportedDef.edges)
    } finally {
      await deleteWorkflow(app, workflowName)
      await deleteWorkflow(app, reimportedName)
    }
  })

  test('imports a workflow from the workflows list page', async ({ app }) => {
    const workflowName = buildUniqueName('import-list')
    const workflowDef = {
      triggers: [{ id: 'trigger_manual', type: 'manual_trigger', name: 'Manual trigger', parameters: {} }],
      nodes: [{ id: 'n1', type: 'script_python', name: 'Script', parameters: { code: 'print("test")' } }],
      edges: [{ from: 'trigger_manual', to: 'n1' }],
    } as unknown as V2WorkflowDefinition

    try {
      await navigateViaSidebar(app, 'Workflows', '/workflows')
      await importFromWorkflowsList(app, workflowDef, workflowName)
      await app.getByPlaceholder('Filter by name').fill(workflowName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(app.getByRole('link', { name: workflowName, exact: true })).toBeVisible()
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('exports a workflow from the workflows list page', async ({ app }) => {
    const workflowName = buildUniqueName('export-list')
    try {
      await createBasicWorkflowViaApi(app, workflowName, 'Action 1')
      const exportedDef = await exportFromWorkflowsList(app, workflowName)
      expect(Array.isArray(exportedDef.triggers)).toBe(true)
      expect(Array.isArray(exportedDef.nodes)).toBe(true)
      expect(Array.isArray(exportedDef.edges)).toBe(true)
      expect(exportedDef.triggers.length).toBeGreaterThan(0)
      expect(exportedDef.nodes.length).toBeGreaterThan(0)
      expect(exportedDef.edges.length).toBeGreaterThan(0)
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('imports a workflow from the builder toolbar kebab menu', async ({ app }) => {
    const workflowName = buildUniqueName('import-builder')
    const workflowDef = {
      triggers: [{ type: 'manual_trigger', name: 'Imported Trigger' }],
      nodes: [
        {
          id: 'n1',
          type: 'script_python',
          name: 'Imported Script',
          parameters: { code: 'print("imported")' },
        },
      ],
      edges: [{ from: 'triggers/0', to: 'n1' }],
    } as unknown as V2WorkflowDefinition

    try {
      await navigateViaSidebar(app, 'Workflow Builder', '/workflow-builder/new')
      await confirmNewWorkflowProject(app)
      await selectProjectIfRequired(app)

      const fileInput = app.locator('input[type="file"][accept=".json"]')
      await uploadWorkflowFile(fileInput, workflowDef)
      await app.getByLabel('Workflow actions').click()
      await app.getByRole('menuitem', { name: 'Import workflow' }).click()

      await verifyStepVisible(app, 'Imported Trigger')
      await verifyStepVisible(app, 'Imported Script')

      await saveWorkflow(app, workflowName)
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('exports a workflow from the builder toolbar kebab menu', async ({ app }) => {
    const workflowName = buildUniqueName('export-builder')
    try {
      await createBasicWorkflowViaApi(app, workflowName, 'Builder Action')
      // Open via the list page's row link (client-side navigation): a direct
      // builder URL would force a full page reload whose auth bootstrap can
      // exceed fixed waits when parallel workers share one API.
      await navigateViaSidebar(app, 'Workflows', '/workflows')
      await app.getByPlaceholder('Filter by name').fill(workflowName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      const row = app.getByRole('grid', { name: 'Workflows table' }).getByRole('row', {
        name: new RegExp(workflowName),
      })
      await row.getByRole('link', { name: workflowName, exact: true }).click()
      await expect(app.getByPlaceholder('Workflow name')).toHaveValue(workflowName)
      const exportedDef = await downloadAndParseWorkflow(app, async () => {
        await app.getByLabel('Workflow actions').click()
        await app.getByRole('menuitem', { name: 'Export workflow' }).click()
      })
      expect(exportedDef).toHaveProperty('triggers')
      expect(exportedDef).toHaveProperty('nodes')
      expect(exportedDef).toHaveProperty('edges')
      expect(exportedDef.nodes.some((n) => n.name === 'Builder Action')).toBe(true)
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('preserves node positions during export and import', async ({ app }) => {
    const workflowName = buildUniqueName('positions')
    const workflowWithPositions = {
      triggers: [
        { id: 'manual_trigger_0', type: 'manual_trigger', name: 'Manual trigger', position: { x: 100, y: 200 } },
      ],
      nodes: [
        {
          id: 'n1',
          type: 'script_python',
          name: 'Positioned Script',
          parameters: { code: 'print("positioned")' },
          position: { x: 400, y: 300 },
        },
      ],
      edges: [{ from: 'triggers/0', to: 'n1' }],
    } as unknown as V2WorkflowDefinition

    try {
      await navigateViaSidebar(app, 'Workflow Builder', '/workflow-builder/new')
      await confirmNewWorkflowProject(app)
      await selectProjectIfRequired(app)

      const fileInput = app.locator('input[type="file"][accept=".json"]')
      await uploadWorkflowFile(fileInput, workflowWithPositions)
      await app.getByLabel('Workflow actions').click()
      await app.getByRole('menuitem', { name: 'Import workflow' }).click()

      await verifyStepVisible(app, 'Manual trigger')
      await verifyStepVisible(app, 'Positioned Script')

      const exportedDef = await downloadAndParseWorkflow(app, async () => {
        await app.getByLabel('Workflow actions').click()
        await app.getByRole('menuitem', { name: 'Export workflow' }).click()
      })

      expect(exportedDef.triggers[0].position).toEqual(workflowWithPositions.triggers[0].position)
      const scriptNode = exportedDef.nodes.find((n) => n.name === 'Positioned Script')
      expect(scriptNode).toBeDefined()
      expect(scriptNode?.position).toEqual(workflowWithPositions.nodes[0].position)

      await saveWorkflow(app, workflowName)
    } finally {
      await deleteWorkflow(app, workflowName)
    }
  })

  test('preserves credential references during export and import', async ({ app }) => {
    // The full create → export → import → reopen round trip takes ~35s solo
    // and roughly doubles under parallel worker load; triple the budget so
    // the assertions, not the clock, decide the outcome.
    test.slow()
    const workflowName = buildUniqueName('cred-roundtrip')
    const reimportedName = `${workflowName}-reimported`
    const credName = buildUniqueName('e2e-cred')

    try {
      // Create the credential via the API: its UI creation flow is incidental
      // to what this test verifies (the reference survives an export/import
      // round trip), and navigating to the credentials page costs most of the
      // test's time budget under parallel worker load.
      const project = await ensureProject(app)
      if (!project) {
        throw new Error('Project required to create the test credential')
      }
      const credId = await createCredentialViaApi(app, { name: credName, projectId: project.id })
      if (!credId) {
        throw new Error('Failed to create the test credential via the API')
      }

      await startWorkflowWithTrigger(app)
      const credentialsLoaded = app.waitForResponse(isCredentialsResponse)
      const panel = await clickAddConnectedStep(app)
      await panel.getByRole('button', { name: 'Action', exact: true }).click()
      await panel.getByRole('button', { name: 'REST API', exact: true }).click()

      await app.getByRole('textbox', { name: 'Name', exact: true }).fill('API Call')
      await app.getByRole('textbox', { name: 'URL', exact: true }).fill('https://api.example.com/test')
      await credentialsLoaded

      const credToggle = app.getByRole('button', { name: 'Authentication credential', exact: true })
      await expect(credToggle).toBeEnabled({ timeout: 10_000 })
      await credToggle.click()
      const credOption = app.getByRole('option', { name: credName, exact: true })
      await credOption.waitFor({ state: 'visible', timeout: 15_000 })
      await credOption.click()
      await expect(credToggle).toContainText(credName)

      await app.getByRole('button', { name: 'Create' }).click()
      await closeStepEditorPanel(app)
      await saveWorkflow(app, workflowName)

      const exportedDef = await exportFromWorkflowsList(app, workflowName)
      const apiNode = exportedDef.nodes.find((n) => n.type === 'http_request')
      expect(apiNode).toBeDefined()
      const nodeParams = apiNode?.parameters ?? apiNode?.config
      expect(nodeParams).toHaveProperty('credential_id')

      await importFromWorkflowsList(app, exportedDef, reimportedName)

      await app.getByRole('link', { name: reimportedName, exact: true }).click()
      // The canvas node can be clicked while React Flow is still wiring up
      // its event handlers, which swallows the click and never opens the
      // editor; clickStep retries until the editor shows the step.
      await clickStep(app, 'API Call')
      // The credentials list may be served from the SPA's query cache on this
      // second form open, so there may be no network response to wait for.
      // The toggle assertion below is the actual round-trip check.
      const reloadedCredToggle = app.getByRole('button', { name: 'Authentication credential', exact: true })
      await expect(reloadedCredToggle).toBeVisible({ timeout: 20_000 })
      await expect(reloadedCredToggle).toContainText(credName, { timeout: 20_000 })
    } finally {
      await deleteWorkflow(app, workflowName)
      await deleteWorkflow(app, reimportedName)
      await deleteCredentialByName(app, credName)
    }
  })

  test('rejects malformed JSON import with inline error', async ({ app }) => {
    const seedName = buildUniqueName('seed-malformed')
    await createBasicWorkflowViaApi(app, seedName, 'Seed action')

    try {
      await navigateViaSidebar(app, 'Workflows', '/workflows')
      await selectFirstProject(app)
      await app.getByPlaceholder('Filter by name').fill(seedName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(app.getByRole('link', { name: seedName, exact: true })).toBeVisible({ timeout: 15_000 })

      await waitForUIReady(app)
      await openWorkflowsImportDialog(app)
      const dialog = app.getByRole('dialog')
      await expect(dialog).toBeVisible()

      const fileInput = app.locator('input[type="file"]')
      await fileInput.setInputFiles({
        name: 'invalid.json',
        mimeType: 'application/json',
        buffer: Buffer.from('{not valid json!!!}'),
      })
      await dialog.getByLabel(/Workflow name/i).fill(buildUniqueName('invalid-import'))
      await dialog.getByRole('button', { name: /^Import workflow$/i }).click()

      await expect(dialog.getByText(/Expected property name|Unexpected token/i)).toBeVisible()
      await expect(dialog).toBeVisible()
    } finally {
      await deleteWorkflow(app, seedName)
    }
  })

  test('rejects import with missing required fields', async ({ app }) => {
    const seedName = buildUniqueName('seed-missing')
    await createBasicWorkflowViaApi(app, seedName, 'Seed action')

    try {
      await navigateViaSidebar(app, 'Workflows', '/workflows')
      await selectFirstProject(app)
      await app.getByPlaceholder('Filter by name').fill(seedName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(app.getByRole('link', { name: seedName, exact: true })).toBeVisible({ timeout: 15_000 })

      await waitForUIReady(app)
      await openWorkflowsImportDialog(app)
      const dialog = app.getByRole('dialog')
      await expect(dialog).toBeVisible()

      const fileInput = app.locator('input[type="file"]')
      await fileInput.setInputFiles({
        name: 'invalid.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ foo: 'bar' })),
      })
      await dialog.getByLabel(/Workflow name/i).fill(buildUniqueName('invalid-import'))
      await dialog.getByRole('button', { name: /^Import workflow$/i }).click()

      await expect(
        dialog.getByText('File is missing required workflow definition fields (triggers, nodes, edges must be arrays)')
      ).toBeVisible()
      await expect(dialog).toBeVisible()
    } finally {
      await deleteWorkflow(app, seedName)
    }
  })

  test('rejects import with invalid node structure', async ({ app }) => {
    const seedName = buildUniqueName('seed-invalid-node')
    await createBasicWorkflowViaApi(app, seedName, 'Seed action')

    try {
      await navigateViaSidebar(app, 'Workflows', '/workflows')
      await selectFirstProject(app)
      await app.getByPlaceholder('Filter by name').fill(seedName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(app.getByRole('link', { name: seedName, exact: true })).toBeVisible({ timeout: 15_000 })

      await waitForUIReady(app)
      await openWorkflowsImportDialog(app)
      const dialog = app.getByRole('dialog')
      await expect(dialog).toBeVisible()

      const definition = {
        triggers: [{ type: 'manual_trigger' }],
        nodes: [{ name: 'Missing id and type' }],
        edges: [],
      }
      const fileInput = app.locator('input[type="file"]')
      await fileInput.setInputFiles({
        name: 'invalid.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(definition)),
      })
      await dialog.getByLabel(/Workflow name/i).fill(buildUniqueName('invalid-import'))
      await dialog.getByRole('button', { name: /^Import workflow$/i }).click()

      await expect(dialog.getByText(/Each node must have "id" and "type" field/)).toBeVisible()
      await expect(dialog).toBeVisible()
    } finally {
      await deleteWorkflow(app, seedName)
    }
  })

  test('rejects import with unsupported schema version', async ({ app }) => {
    const seedName = buildUniqueName('seed-version')
    await createBasicWorkflowViaApi(app, seedName, 'Seed action')

    try {
      await navigateViaSidebar(app, 'Workflows', '/workflows')
      await selectFirstProject(app)
      await app.getByPlaceholder('Filter by name').fill(seedName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(app.getByRole('link', { name: seedName, exact: true })).toBeVisible({ timeout: 15_000 })

      await waitForUIReady(app)
      await openWorkflowsImportDialog(app)
      const dialog = app.getByRole('dialog')
      await expect(dialog).toBeVisible()

      const definition = {
        schema_version: '1.0.0',
        triggers: [{ type: 'manual_trigger' }],
        nodes: [{ id: 'n1', type: 'script_python' }],
        edges: [],
      }
      const fileInput = app.locator('input[type="file"]')
      await fileInput.setInputFiles({
        name: 'invalid.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(definition)),
      })
      await dialog.getByLabel(/Workflow name/i).fill(buildUniqueName('invalid-import'))
      await dialog.getByRole('button', { name: /^Import workflow$/i }).click()

      await expect(dialog.getByText(/Unsupported schema version.*Expected 2\.0\.0/)).toBeVisible()
      await expect(dialog).toBeVisible()
    } finally {
      await deleteWorkflow(app, seedName)
    }
  })

  test('clears import error and retries successfully with valid file', async ({ app }) => {
    const seedName = buildUniqueName('seed-retry')
    const workflowName = buildUniqueName('retry-import')
    await createBasicWorkflowViaApi(app, seedName, 'Seed action')

    try {
      await navigateViaSidebar(app, 'Workflows', '/workflows')
      await selectFirstProject(app)
      await app.getByPlaceholder('Filter by name').fill(seedName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(app.getByRole('link', { name: seedName, exact: true })).toBeVisible({ timeout: 15_000 })

      await waitForUIReady(app)
      await openWorkflowsImportDialog(app)
      const dialog = app.getByRole('dialog')
      await expect(dialog).toBeVisible()

      const fileInput = app.locator('input[type="file"]')
      await fileInput.setInputFiles({
        name: 'invalid.json',
        mimeType: 'application/json',
        buffer: Buffer.from('{bad json}'),
      })
      await dialog.getByLabel(/Workflow name/i).fill(buildUniqueName('invalid-import'))
      await dialog.getByRole('button', { name: /^Import workflow$/i }).click()
      await expect(dialog.getByText(/Expected property name|Unexpected token/i)).toBeVisible()

      await dialog.getByRole('button', { name: 'Clear' }).click()
      await expect(dialog.getByText(/Expected property name|Unexpected token/i)).not.toBeVisible()

      // Export the seed workflow to get a guaranteed-valid definition
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(dialog).not.toBeVisible()
      const validDef = await exportFromWorkflowsList(app, seedName)

      await openWorkflowsImportDialog(app)
      const retryDialog = app.getByRole('dialog')
      await expect(retryDialog).toBeVisible()

      await uploadWorkflowFile(app.locator('input[type="file"]'), validDef)
      await retryDialog.getByLabel(/Workflow name/i).fill(workflowName)

      const dialogProjectInput = retryDialog.getByPlaceholder('Select a project')
      if ((await dialogProjectInput.count()) > 0 && (await dialogProjectInput.isVisible())) {
        await selectFirstProject(app)
      }

      await retryDialog.getByRole('button', { name: /^Import workflow$/i }).click()
      await expect(retryDialog).not.toBeVisible({ timeout: 15_000 })

      await app.getByPlaceholder('Filter by name').fill(workflowName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      await expect(app.getByRole('link', { name: workflowName, exact: true })).toBeVisible()
    } finally {
      await deleteWorkflow(app, seedName)
      await deleteWorkflow(app, workflowName)
    }
  })
})
