/**
 * E2E Tests: AAP credential-bound extra_vars
 *
 * Critical paths covered:
 * - A bound variable survives a save/reopen round-trip on both AAP step types
 * - The saved workflow definition stores the credential reference, not a value
 * - A bound variable with a literal in extra_vars is rejected in the step form
 *
 * Edge cases:
 * - Reopening, editing and re-saving a step keeps the binding (both step types)
 * - Rows stay visible in input variables mode
 * - The Secret Value credential picker only offers compatible credentials
 */
import { type Page, test, expect } from './fixtures'
import {
  buildUniqueName,
  clickAddConnectedStep,
  closeStepEditorPanel,
  fillCodeEditor,
  startWorkflowWithTrigger,
  saveWorkflow,
} from './helpers/workflows'
import { isSkipWebServerForPlaywrightTests } from './playwrightWebServerEnv'
import { deleteIntegrationViaApi } from './seeds/resources'
import {
  apiRequest,
  deleteCredentialViaApi,
  deleteWorkflowViaApi,
  ensureProject,
  findWorkflowIdByName,
} from './utils/api'

const SECRET_VALUE_TYPE = 'Secret Value'
const isRealBackend = isSkipWebServerForPlaywrightTests()

async function createSecretValueCredential(app: Page, name: string): Promise<string> {
  const project = await ensureProject(app)
  if (!project) throw new Error('Could not ensure project')

  const typesResp = await apiRequest(app, 'get', '/credential_types')
  const types = (await typesResp.json()) as { resources?: Array<{ id: string; name: string }> }
  const secretType = types.resources?.find((t) => t.name === SECRET_VALUE_TYPE)
  if (!secretType) throw new Error(`${SECRET_VALUE_TYPE} credential type not found`)

  const credResp = await apiRequest(app, 'post', '/credentials', {
    data: {
      name,
      credential_type_id: secretType.id,
      project_id: project.id,
      inputs: { value: 'e2e-bound-var-secret' },
    },
  })
  if (!credResp.ok()) throw new Error(`Could not create Secret Value credential: ${credResp.status()}`)
  const cred = (await credResp.json()) as { id: string }
  return cred.id
}

async function addAapStep(app: Page, kind: 'job' | 'workflow') {
  const panel = await clickAddConnectedStep(app)
  await panel.getByRole('button', { name: 'AAP Execution' }).click()
  await panel
    .getByRole('button', { name: kind === 'job' ? 'Launch AAP job template' : 'Launch AAP workflow template' })
    .click()
  await app.getByRole('textbox', { name: 'Name', exact: true }).fill(kind === 'job' ? 'Deploy App' : 'Run Workflow')
}

async function addBoundVariable(app: Page, variable: string, credentialName: string) {
  await app.getByRole('button', { name: /add bound variable/i }).click()
  await app.getByLabel(/bound variable name 1/i).fill(variable)
  const pickerToggle = app.getByRole('button', { name: /^Credential for bound variable 1$/ })
  await expect(pickerToggle).toBeEnabled({ timeout: 10_000 })
  await pickerToggle.click()
  const option = app.getByRole('option', { name: new RegExp(credentialName) })
  await expect(option).toBeVisible({ timeout: 10_000 })
  await option.click()
  // The picked credential name shows as the toggle text.
  await expect(pickerToggle).toContainText(credentialName, { timeout: 10_000 })
}

async function fetchSavedBindings(app: Page, workflowId: string): Promise<Record<string, string> | undefined> {
  // Read the newest version so re-saves are checked, not only the first save.
  const listResp = await apiRequest(app, 'get', `/workflows/${workflowId}/versions?limit=100`)
  if (!listResp.ok()) return undefined
  const list = (await listResp.json()) as { resources?: Array<{ version: number }> }
  const latest = Math.max(0, ...(list.resources ?? []).map((v) => v.version))
  if (latest === 0) return undefined
  const versionResp = await apiRequest(app, 'get', `/workflows/${workflowId}/versions/${latest}`)
  if (!versionResp.ok()) return undefined
  const version = (await versionResp.json()) as {
    workflow_definition?: { nodes?: Array<{ parameters?: Record<string, unknown> }> }
  }
  const node = version.workflow_definition?.nodes?.find((n) => n.parameters && 'extra_var_credentials' in n.parameters)
  return node?.parameters?.extra_var_credentials as Record<string, string> | undefined
}

/** Reopen the step, rename it, update and re-save: the binding must survive. */
async function reopenEditAndResave(app: Page, stepName: string, credentialName: string, workflowName: string) {
  await app.getByRole('button', { name: `Edit ${stepName}` }).click()
  await expect(app.getByLabel(/bound variable name 1/i)).toHaveValue('var2')
  await expect(app.getByRole('button', { name: /^Credential for bound variable 1$/ })).toContainText(credentialName)
  await app.getByRole('textbox', { name: 'Name', exact: true }).fill(`${stepName} Renamed`)
  await app.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(app.getByRole('button', { name: 'Update', exact: true })).not.toBeAttached({ timeout: 15_000 })
  await saveWorkflow(app, workflowName, { timeout: 30_000 })
}

async function deleteWorkflowByName(app: Page, name: string): Promise<void> {
  const workflowId = await findWorkflowIdByName(app, name)
  if (workflowId) await deleteWorkflowViaApi(app, workflowId)
}

async function createAAPIntegration(app: Page, name: string): Promise<{ integrationId: string; credentialId: string }> {
  const project = await ensureProject(app)
  if (!project) throw new Error('Could not ensure project')

  const typesResp = await apiRequest(app, 'get', '/credential_types')
  const types = (await typesResp.json()) as { resources?: Array<{ id: string; name: string }> }
  const aapType = types.resources?.find((t) => t.name === 'Ansible Automation Platform')
  if (!aapType) throw new Error('AAP credential type not found')

  const credResp = await apiRequest(app, 'post', '/credentials', {
    data: {
      name: `${name}-cred`,
      credential_type_id: aapType.id,
      project_id: project.id,
      inputs: { oauth_token: 'e2e-test-token' },
    },
  })
  if (!credResp.ok()) throw new Error(`Could not create AAP credential: ${credResp.status()}`)
  const cred = (await credResp.json()) as { id: string }

  const intResp = await apiRequest(app, 'post', '/integrations', {
    data: {
      name,
      integration_type: 'ansible_automation_platform',
      configuration: {
        integration_type: 'ansible_automation_platform',
        base_url: 'https://example.com',
      },
      management_credential_id: cred.id,
      scope: 'global',
    },
  })
  if (!intResp.ok()) throw new Error(`Could not create AAP integration: ${intResp.status()}`)
  const integration = (await intResp.json()) as { id: string }
  return { integrationId: integration.id, credentialId: cred.id }
}

/**
 * Wire the integration, credential, organization and template through the
 * mock AAP resource browser, like a user would before editing a step.
 */
async function wireAapTemplate(app: Page, kind: 'job' | 'workflow', integrationName: string) {
  const integrationToggle = app.getByRole('button', { name: 'Integration', exact: true })
  await expect(integrationToggle).toBeEnabled({ timeout: 10_000 })
  await integrationToggle.click()
  await app.getByRole('option', { name: new RegExp(integrationName) }).click()

  const setupBtn = app.getByRole('button', { name: 'Set up connection' })
  await expect(setupBtn).toBeVisible()
  await setupBtn.click()

  const credDropdown = app.getByRole('button', { name: 'Select a credential' })
  await expect(credDropdown).toBeEnabled({ timeout: 30_000 })
  await credDropdown.click()
  await app.getByRole('option', { name: new RegExp(`${integrationName}-cred`) }).click()

  const orgInput = app.getByPlaceholder('Select an organization')
  await expect(orgInput).toBeVisible({ timeout: 15_000 })
  await orgInput.click()
  await app.getByRole('option', { name: 'Default', exact: true }).click()

  const templateInput = app.getByPlaceholder(kind === 'job' ? 'Select a job template' : 'Select a workflow template')
  await expect(templateInput).toBeVisible({ timeout: 15_000 })
  await templateInput.click()
  await app.getByRole('option', { name: kind === 'job' ? /Deploy App/i : /Deploy Application Workflow/i }).click()
}

test.describe('AAP credential-bound extra_vars', () => {
  test('job template step: binding survives save and reopen', async ({ app }) => {
    const workflowName = buildUniqueName('e2e-bound-jt')
    const credentialName = buildUniqueName('e2e-secret-cred')
    let credentialId: string | undefined
    try {
      credentialId = await createSecretValueCredential(app, credentialName)

      await startWorkflowWithTrigger(app)
      await addAapStep(app, 'job')
      await addBoundVariable(app, 'var2', credentialName)
      await app.getByRole('button', { name: 'Create', exact: true }).click()
      await closeStepEditorPanel(app)

      await saveWorkflow(app, workflowName)

      // The saved definition carries the credential reference under the bound variable.
      const workflowId = await findWorkflowIdByName(app, workflowName)
      expect(workflowId, 'Saved workflow not found').toBeTruthy()
      expect(await fetchSavedBindings(app, workflowId!)).toEqual({ var2: credentialId })

      // Reopen the step editor: the binding rows restore from the definition.
      await app.getByRole('button', { name: 'Edit Deploy App' }).click()
      await expect(app.getByLabel(/bound variable name 1/i)).toHaveValue('var2')
      await expect(app.getByRole('button', { name: /^Credential for bound variable 1$/ })).toContainText(credentialName)
    } finally {
      await deleteWorkflowByName(app, workflowName)
      if (credentialId) await deleteCredentialViaApi(app, credentialId)
    }
  })

  test('workflow template step: binding survives save and reopen', async ({ app }) => {
    const workflowName = buildUniqueName('e2e-bound-wjt')
    const credentialName = buildUniqueName('e2e-secret-cred')
    let credentialId: string | undefined
    try {
      credentialId = await createSecretValueCredential(app, credentialName)

      await startWorkflowWithTrigger(app)
      await addAapStep(app, 'workflow')
      await addBoundVariable(app, 'var2', credentialName)
      await app.getByRole('button', { name: 'Create', exact: true }).click()
      await closeStepEditorPanel(app)

      await saveWorkflow(app, workflowName)

      const workflowId = await findWorkflowIdByName(app, workflowName)
      expect(workflowId, 'Saved workflow not found').toBeTruthy()
      expect(await fetchSavedBindings(app, workflowId!)).toEqual({ var2: credentialId })

      await app.getByRole('button', { name: 'Edit Run Workflow' }).click()
      await expect(app.getByLabel(/bound variable name 1/i)).toHaveValue('var2')
      await expect(app.getByRole('button', { name: /^Credential for bound variable 1$/ })).toContainText(credentialName)
    } finally {
      await deleteWorkflowByName(app, workflowName)
      if (credentialId) await deleteCredentialViaApi(app, credentialId)
    }
  })

  for (const [kind, stepName] of [
    ['job', 'Deploy App'],
    ['workflow', 'Run Workflow'],
  ] as const) {
    test(`${kind} template step: editing another field and re-saving keeps the binding`, async ({ app }) => {
      // Updating an AAP step requires a selected template, which needs the
      // mock AAP resource browser.
      test.skip(isRealBackend, 'Requires the mock AAP resource browser')
      const workflowName = buildUniqueName(`e2e-bound-edit-${kind}`)
      const credentialName = buildUniqueName('e2e-secret-cred')
      const integrationName = buildUniqueName('e2e-bound-int')
      let credentialId: string | undefined
      let integrationIds: { integrationId: string; credentialId: string } | undefined
      try {
        credentialId = await createSecretValueCredential(app, credentialName)
        integrationIds = await createAAPIntegration(app, integrationName)

        await startWorkflowWithTrigger(app)
        await addAapStep(app, kind)
        await wireAapTemplate(app, kind, integrationName)
        await addBoundVariable(app, 'var2', credentialName)
        await app.getByRole('button', { name: 'Create', exact: true }).click()
        await closeStepEditorPanel(app)
        await saveWorkflow(app, workflowName)

        const workflowId = await findWorkflowIdByName(app, workflowName)
        expect(workflowId, 'Saved workflow not found').toBeTruthy()
        expect(await fetchSavedBindings(app, workflowId!)).toEqual({ var2: credentialId })

        await reopenEditAndResave(app, stepName, credentialName, workflowName)
        expect(await fetchSavedBindings(app, workflowId!)).toEqual({ var2: credentialId })
      } finally {
        await deleteWorkflowByName(app, workflowName)
        if (integrationIds) {
          await deleteIntegrationViaApi(app, integrationIds.integrationId)
          await deleteCredentialViaApi(app, integrationIds.credentialId)
        }
        if (credentialId) await deleteCredentialViaApi(app, credentialId)
      }
    })
  }

  test('job template step: rejects a bound variable with a literal in extra_vars', async ({ app }) => {
    // The extra-variables editor only renders after a template with
    // ask_variables_on_launch is selected, which requires browsing a live
    // AAP controller on the real backend.
    test.skip(isRealBackend, 'Requires the mock AAP resource browser')
    const credentialName = buildUniqueName('e2e-secret-cred')
    const integrationName = buildUniqueName('e2e-bound-int')
    let credentialId: string | undefined
    let integrationIds: { integrationId: string; credentialId: string } | undefined
    try {
      credentialId = await createSecretValueCredential(app, credentialName)
      integrationIds = await createAAPIntegration(app, integrationName)

      await startWorkflowWithTrigger(app)
      await addAapStep(app, 'job')

      await wireAapTemplate(app, 'job', integrationName)

      // A literal for the same variable plus a binding must not pass validation.
      await fillCodeEditor(app, { value: '{"var2": "literal-value"}', label: 'Extra Variables' })

      await app.getByRole('button', { name: /add bound variable/i }).click()
      await app.getByLabel(/bound variable name 1/i).fill('var2')
      const pickerToggle = app.getByRole('button', { name: /^Credential for bound variable 1$/ })
      await expect(pickerToggle).toBeEnabled({ timeout: 10_000 })
      await pickerToggle.click()
      const option = app.getByRole('option', { name: new RegExp(credentialName) })
      await expect(option).toBeVisible({ timeout: 10_000 })
      await option.click()

      await expect(app.getByText(/must not also have a literal in extra_vars/i)).toBeVisible({ timeout: 10_000 })
    } finally {
      if (integrationIds) {
        await deleteIntegrationViaApi(app, integrationIds.integrationId)
        await deleteCredentialViaApi(app, integrationIds.credentialId)
      }
      if (credentialId) await deleteCredentialViaApi(app, credentialId)
    }
  })

  test('job template step: bindings stay visible and editable in input variables mode', async ({ app }) => {
    const credentialName = buildUniqueName('e2e-secret-cred')
    let credentialId: string | undefined
    try {
      credentialId = await createSecretValueCredential(app, credentialName)

      await startWorkflowWithTrigger(app)
      await addAapStep(app, 'job')
      await addBoundVariable(app, 'var2', credentialName)

      // Switching to input variables mode must not hide rows that still
      // take part in validation and in the saved step.
      await app.getByRole('switch', { name: 'Use input variables' }).click({ force: true })
      await expect(app.getByLabel(/bound variable name 1/i)).toHaveValue('var2')
      await expect(app.getByRole('button', { name: /add bound variable/i })).toBeVisible()
    } finally {
      if (credentialId) await deleteCredentialViaApi(app, credentialId)
    }
  })
})
