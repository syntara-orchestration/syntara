/**
 * Helper functions for adding each v2 workflow step type via the builder UI.
 *
 * V2 step types:
 *   Trigger:      manual, webhook, eda, scheduled
 *   Executors:    script_python, script_bash, http_request, agentic, aap_job_template, approval
 *   Control flow: condition, loop (basic)
 *
 * Converge helpers live in v2-steps-converge.ts.
 * Advanced loop and wait helpers live in v2-steps-loop.ts.
 *
 * Each helper opens the add-step panel, selects the correct category/type,
 * fills the minimum required form fields, submits, and closes the editor.
 */

import {
  DEFAULT_BUILDER_GROUP_LABEL,
  EXPRESSION_MODE_LABELS,
} from '../../src/components/expressions/expressionBuilderLabels'
import { expect, type Page } from '../fixtures'

import { canvasStepNode, clickCanvasStepToOpenEditor } from './canvas-interaction'
import {
  ensureLlmCredential,
  ensureAapIntegration,
  createLlmIntegration,
  deleteLlmIntegration,
  selectLlmCredential,
} from './llm-helpers'
import {
  addStepPanel,
  clickAddConnectedStep,
  closeStepEditorPanel,
  fillCodeEditor,
  openStepForEditing,
  triggerLayout,
} from './workflows'

export { ensureLlmCredential, createLlmIntegration, deleteLlmIntegration, selectLlmCredential }

/** Switch one expression builder (Condition group) to raw / freeform mode. */
async function switchExpressionBuilderToRaw(page: Page, builderIndex = 0) {
  const builder = page.getByRole('group', { name: DEFAULT_BUILDER_GROUP_LABEL }).nth(builderIndex)
  const modeToggle = builder.getByRole('button', {
    name: new RegExp(`^(${EXPRESSION_MODE_LABELS.visual}|${EXPRESSION_MODE_LABELS.raw})$`),
  })
  await expect(modeToggle).toBeVisible({ timeout: 15_000 })
  if ((await modeToggle.textContent())?.trim() === EXPRESSION_MODE_LABELS.raw) {
    return
  }
  await modeToggle.click()
  await page.getByRole('option', { name: EXPRESSION_MODE_LABELS.raw, exact: true }).click()
  await expect(builder.getByLabel(/Raw expression/i)).toBeVisible()
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Select a category then a subtype within the add-step panel. */
export async function selectCategoryAndStepType(page: Page, category: string, subtype: string) {
  const panel = addStepPanel(page)
  await panel.getByRole('button', { name: category, exact: true }).click()
  const subtypeBtn = panel.getByRole('button', { name: subtype, exact: true })
  await expect(subtypeBtn).toBeVisible({ timeout: 5_000 })
  await subtypeBtn.click()
}

/** Select a direct (non-category) button in the add-step panel. */
async function selectDirectStepType(page: Page, label: string | RegExp) {
  const panel = addStepPanel(page)
  const btn = panel.getByRole('button', { name: label })
  await expect(btn).toBeVisible({ timeout: 5_000 })
  await btn.click()
}

// ---------------------------------------------------------------------------
// Trigger
// ---------------------------------------------------------------------------

/** Click "Add connected step" on an edge and wait for the add-step panel. */
export async function openAddStepPanel(page: Page, preferredHandle?: string) {
  await clickAddConnectedStep(page, preferredHandle)
}

/** Add a manual trigger. Must be called on a fresh /workflow-builder/new page. */
export async function addManualTrigger(page: Page, name = 'Manual trigger') {
  // Wait for page to finish loading
  await expect(page.getByRole('progressbar', { name: 'Loading' })).not.toBeVisible({ timeout: 15000 })

  // Wait for trigger selection panel with correct heading text
  await expect(page.getByRole('heading', { name: /select a trigger step/i })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: 'Manual trigger' }).click()
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  // Panel auto-closes after adding trigger - no manual close needed
}

/** Add a form trigger. Must be called on a fresh /workflow-builder/new page. */
export async function addFormTrigger(page: Page, name = 'Form trigger') {
  await expect(page.getByRole('progressbar', { name: 'Loading' })).not.toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('heading', { name: /select a trigger step/i })).toBeVisible({ timeout: 10_000 })
  await page.getByRole('button', { name: 'Form trigger' }).click()
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Create', exact: true })).not.toBeAttached({ timeout: 10_000 })
}

/** Select a service account in the trigger form's "Authorized service accounts" dropdown. */
async function selectServiceAccount(page: Page, serviceAccountName: string) {
  // Two buttons match /authorized service accounts/i: the toggle (has text "Select service
  // accounts") and the FormLabelWithHelp icon (aria-label "Authorized service accounts help",
  // no text content). Filter by text content to target only the toggle and to wait for the
  // loading spinner to clear.
  const toggle = page
    .getByRole('button', { name: /authorized service accounts/i })
    .filter({ hasText: /select service accounts/i })
  await toggle.click()
  // PF v6 SelectOption with hasCheckbox renders <li role="menuitem">, NOT role="option".
  // getByRole('option') would find zero elements here. Scope to the listbox and match by text.
  await page.getByRole('listbox').getByRole('menuitem').filter({ hasText: serviceAccountName }).click()
  await page.keyboard.press('Escape')
}

/** Add a webhook (API) trigger. Must be called on a fresh /workflow-builder/new page. */
export async function addWebhookTrigger(page: Page, name: string, webhookPath: string, serviceAccountName: string) {
  // Wait for page to finish loading
  await expect(page.getByRole('progressbar', { name: 'Loading' })).not.toBeVisible({ timeout: 15000 })

  // Wait for trigger selection panel with correct heading text
  await expect(page.getByRole('heading', { name: /select a trigger step/i })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: 'Webhook trigger', exact: true }).click()
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await page.getByRole('textbox', { name: 'Webhook path' }).fill(webhookPath)
  await selectServiceAccount(page, serviceAccountName)
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  // Panel auto-closes after adding trigger - no manual close needed
}

/** Add an EDA (Event-Driven Ansible) trigger. Must be called on a fresh /workflow-builder/new page. */
export async function addEdaTrigger(page: Page, name: string, webhookPath: string, serviceAccountName: string) {
  // Wait for page to finish loading
  await expect(page.getByRole('progressbar', { name: 'Loading' })).not.toBeVisible({ timeout: 15000 })

  // Wait for trigger selection panel with correct heading text
  await expect(page.getByRole('heading', { name: /select a trigger step/i })).toBeVisible({ timeout: 10000 })
  await page.getByRole('button', { name: 'Event-Driven Ansible trigger', exact: true }).click()
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await page.getByRole('textbox', { name: 'Webhook path' }).fill(webhookPath)
  await selectServiceAccount(page, serviceAccountName)
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  // Panel auto-closes after adding trigger - no manual close needed
}

// ---------------------------------------------------------------------------
// Executor steps
// ---------------------------------------------------------------------------

/** Add a script step (v2 type: "script_python"). */
export async function addPythonScriptStep(page: Page, name: string, code = 'print("hello")') {
  await openAddStepPanel(page)
  await selectCategoryAndStepType(page, 'Action', 'Python Script')
  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(nameInput).toBeVisible({ timeout: 10_000 })
  await expect(nameInput).toBeEditable({ timeout: 5_000 })
  await nameInput.fill(name)
  await fillCodeEditor(page, { value: code })
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/** Add a Bash script step (v2 type: "script_bash"). */
export async function addBashScriptStep(page: Page, name: string, code = 'echo hello') {
  await openAddStepPanel(page)
  await selectCategoryAndStepType(page, 'Action', 'Bash Script')
  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(nameInput).toBeVisible({ timeout: 10_000 })
  await expect(nameInput).toBeEditable({ timeout: 5_000 })
  await nameInput.fill(name)
  await fillCodeEditor(page, { value: code })
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/** Add an HTTP request step (v2 type: "http_request"). */
export async function addHttpRequestStep(page: Page, name: string, url = 'https://api.example.com/data') {
  await openAddStepPanel(page)
  await selectCategoryAndStepType(page, 'Action', 'REST API')
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await page.getByRole('textbox', { name: 'URL', exact: true }).fill(url)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/**
 * Add a Task Agent step (v2 type: "agentic").
 * Caller must call `createLlmIntegration()` before using this helper
 * so the model dropdown has selectable options.
 *
 * Pass `integrationName` (the unique name from `createLlmIntegration`) so the
 * model picker waits for that integration's options instead of racing a
 * two-second timeout against a stale or empty dropdown.
 */
export async function addAgenticStep(page: Page, name: string, prompt = 'Analyze the data', integrationName?: string) {
  const { name: credName } = await ensureLlmCredential(page)
  await openAddStepPanel(page)
  await selectDirectStepType(page, 'Task Agent')
  await expectAiAgentStepFormReady(page)
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await selectLlmCredential(page, credName, integrationName)
  await page.getByRole('textbox', { name: 'Prompt', exact: true }).fill(prompt)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/**
 * Add an AAP job template step (v2 type: "aap_job_template").
 *
 * Creates an AAP integration+credential via the API, then fills the
 * Integration/Organization/Job template dropdowns in the step form.
 */
export async function addAapStep(page: Page, name: string) {
  const { name: integrationName, credName } = await ensureAapIntegration(page)

  // Intercept AAP browse endpoints so the form works without a real AAP server.
  // Against a real backend the proxy would fail because ensureAapIntegration
  // creates an integration with a fake base_url.
  const orgRoute = '**/aap/organizations*'
  const jtRoute = '**/aap/job_templates*'
  await page.route(orgRoute, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, results: [{ id: 1, name: 'Default' }] }),
    })
  )
  await page.route(jtRoute, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: 1,
        results: [{ id: 10, name: 'Deploy App', description: 'Deploy the application', organization: 'Default' }],
      }),
    })
  )

  await openAddStepPanel(page)
  await selectDirectStepType(page, /AAP/i)
  const jobTemplateBtn = addStepPanel(page).getByRole('button', { name: 'Launch AAP job template' })
  await expect(jobTemplateBtn).toBeVisible({ timeout: 5_000 })
  await jobTemplateBtn.click()
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name)

  // Select integration
  const integrationToggle = page.getByRole('button', { name: 'Integration', exact: true })
  await expect(integrationToggle).toBeEnabled({ timeout: 10_000 })
  await integrationToggle.click()
  const integrationOption = page.getByRole('option', { name: new RegExp(integrationName) })
  await expect(integrationOption).toBeVisible({ timeout: 15_000 })
  await integrationOption.click()

  // Set up connection with AAP credential
  const setupBtn = page.getByRole('button', { name: 'Set up connection' })
  await expect(setupBtn).toBeVisible({ timeout: 5_000 })
  await setupBtn.click()
  const credDropdown = page.getByRole('button', { name: 'Select a credential' })
  await expect(credDropdown).toBeEnabled({ timeout: 30_000 })
  await credDropdown.click()
  const credOption = page.getByRole('option', { name: credName })
  await expect(credOption).toBeVisible({ timeout: 10_000 })
  await credOption.click()

  // Select organization
  const orgInput = page.getByPlaceholder('Select an organization')
  await expect(orgInput).toBeVisible({ timeout: 15_000 })
  await orgInput.click()
  await expect(page.getByRole('option', { name: 'Default' })).toBeVisible({ timeout: 10_000 })
  await page.getByRole('option', { name: 'Default' }).click()

  // Select job template
  const templateInput = page.getByPlaceholder('Select a job template')
  await expect(templateInput).toBeVisible({ timeout: 15_000 })
  await templateInput.click()
  const deployOption = page.getByRole('option', { name: /Deploy App/i })
  await expect(deployOption).toBeVisible({ timeout: 10_000 })
  await deployOption.click()

  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)

  await page.unroute(orgRoute)
  await page.unroute(jtRoute)
}

/** Add an approval step (v2 type: "approval") without completing branches. */
export async function addApprovalStep(page: Page, name: string) {
  await openAddStepPanel(page)
  await selectHumanTaskStep(page, 'Approval')
  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(nameInput).toBeVisible({ timeout: 10_000 })
  await nameInput.fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/**
 * Add an approval step with a script step on the "approved" branch.
 * This creates a valid workflow that can be saved.
 * The "rejected" branch is optional per validation rules.
 *
 * Uses `addPythonScriptStepOnHandle` (layout + fit-view retries) instead of `getByText`
 * on the canvas label — React Flow semantic zoom hides step label text once the
 * graph is large enough that fit-view drops below SEMANTIC_ZOOM_MAX_SCALE.
 */
export async function addApprovalStepWithBranch(page: Page, name: string) {
  await addApprovalStep(page, name)
  await addPythonScriptStepOnHandle(page, 'approved', `${name} - approved action`, 'print("approved")')
}

// ---------------------------------------------------------------------------
// Control flow steps
// ---------------------------------------------------------------------------

/**
 * Add a conditional step (v2 type: "condition") using the visual expression builder.
 * @param page - Playwright page object
 * @param name - Step name
 * @param config - Condition configuration
 * @param config.field - Field name to compare (e.g., "status")
 * @param config.operator - Comparison operator (default: "is equal to")
 * @param config.value - Value to compare against
 */
export async function addConditionalStep(
  page: Page,
  name: string,
  config: {
    field: string
    operator?: string
    value: string
  }
) {
  await openAddStepPanel(page)
  await selectCategoryAndStepType(page, 'Logic', 'Conditional')

  // Wait for the form to load
  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(nameInput).toBeVisible({ timeout: 10_000 })
  await nameInput.fill(name)

  // Fill in form builder fields
  const fieldInput = page.getByRole('textbox', { name: 'Field', exact: true })
  await expect(fieldInput).toBeVisible({ timeout: 10_000 })
  await fieldInput.fill(config.field)

  // Change operator if specified (defaults to "is equal to")
  if (config.operator && config.operator !== 'is equal to') {
    // Click the operator dropdown toggle (PatternFly custom dropdown)
    await page.getByLabel('Comparison operator').click()
    // Click the desired option from the menu (exact match to avoid partial matches)
    await page.getByRole('option', { name: config.operator, exact: true }).click()
  }

  // Fill in Value
  const valueInput = page.getByRole('textbox', { name: 'Value', exact: true })
  await expect(valueInput).toBeVisible({ timeout: 10_000 })
  await valueInput.fill(config.value)

  // Create
  const saveButton = page.getByRole('button', { name: 'Create', exact: true })
  await expect(saveButton).toBeEnabled({ timeout: 10_000 })
  await saveButton.click()

  await closeStepEditorPanel(page)
}

/** Add a condition step (v2 type: "condition") without completing branches. */
export async function addConditionStep(page: Page, name: string, expression = 'true') {
  await openAddStepPanel(page)
  await selectCategoryAndStepType(page, 'Logic', 'Conditional')

  // Wait for the form to load
  await expect(page.getByRole('textbox', { name: 'Name', exact: true })).toBeVisible()
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name)

  // Condition type dropdown: form builder or freeform text
  // Switch to freeform text to fill the expression directly
  await switchExpressionBuilderToRaw(page, 0)

  // Wait for raw expression input to appear
  const rawExpressionInput = page.getByLabel(/Raw expression/i)
  await expect(rawExpressionInput).toBeVisible()
  await rawExpressionInput.fill(expression)

  // Click minimize button to close and save
  const closeButton = page.getByRole('button', { name: 'Create', exact: true })
  await expect(closeButton).toBeVisible()
  await closeButton.click()

  await closeStepEditorPanel(page)
}

/**
 * Add a condition step with a script step on the "true" branch.
 * This creates a valid workflow that can be saved.
 * The "false" branch is optional per validation rules.
 */
export async function addConditionStepWithBranch(page: Page, name: string, expression = 'true') {
  await addConditionStep(page, name, expression)

  // Add a step on the "true" branch to satisfy validation
  // The "false" branch is optional
  await addPythonScriptStepOnHandle(page, 'true', `${name} - true action`, 'print("condition is true")')
}

/** Add a Script step from a specific edge stub (e.g. unused condition `false`). */
export async function addPythonScriptStepOnHandle(page: Page, handle: string, name: string, code: string) {
  await openAddStepPanel(page, handle)
  await selectCategoryAndStepType(page, 'Action', 'Python Script')
  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(nameInput).toBeVisible({ timeout: 10_000 })
  await expect(nameInput).toBeEditable({ timeout: 5_000 })
  await nameInput.fill(name)
  await fillCodeEditor(page, { value: code })
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/** Add a loop step (v2 type: "loop") without completing the loop body. Defaults to "For each" loop. */
/** Helper to select a loop type option with fallback handling */
async function selectLoopTypeOption(page: Page) {
  const allOptions = page.getByRole('option')
  const optionCount = await allOptions.count()

  if (optionCount === 0) {
    // No options available, skip
    return
  }

  // Try to select "For each" if it exists and is enabled
  const forEachOption = page.getByRole('option', { name: 'For each', exact: true })
  const forEachExists = await forEachOption.isVisible().catch(() => false)

  if (forEachExists) {
    const isDisabled = await forEachOption.getAttribute('aria-disabled')
    if (isDisabled !== 'true') {
      await forEachOption.click()
      return
    }
  }

  // Try to select first enabled option
  const enabledOptions = page.getByRole('option').filter({ hasNot: page.locator('[aria-disabled="true"]') })
  const enabledCount = await enabledOptions.count()

  if (enabledCount > 0) {
    await enabledOptions.first().click()
  } else {
    // All options disabled, click first option anyway as fallback
    await allOptions.first().click()
  }
}

export async function addLoopStep(page: Page, name: string, items = '${trigger.items}') {
  await openAddStepPanel(page)
  await selectCategoryAndStepType(page, 'Logic', 'Loop')

  // Wait for the form to be fully loaded
  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(nameInput).toBeVisible({ timeout: 10_000 })
  await expect(nameInput).toBeEditable({ timeout: 5_000 })
  await nameInput.fill(name)

  // Handle Type dropdown if present
  const typeSelect = page.getByLabel('Type', { exact: true })
  const typeSelectVisible = await typeSelect.isVisible().catch(() => false)

  if (typeSelectVisible) {
    // Wait for form to finish loading
    await page.waitForTimeout(1000)
    await typeSelect.click()
    // Wait for dropdown options to load
    await page.waitForTimeout(1000)

    await selectLoopTypeOption(page)
  }

  // Fill items expression
  const itemsInput = page.getByRole('textbox', { name: 'Items expression', exact: true })
  const itemsInputVisible = await itemsInput.isVisible().catch(() => false)
  if (itemsInputVisible) {
    await itemsInput.fill(items)
  }

  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/**
 * Add a loop step with a script step in the loop body.
 * This creates a valid workflow that can be saved.
 */
export async function addLoopStepWithBody(page: Page, name: string, items = '${trigger.items}') {
  await addLoopStep(page, name, items)

  // The loop-body stub (`add-node-button-loop`) is often missing from the a11y tree
  // next to unused condition `false` and loop `done` stubs, which makes a generic
  // "Add connected step" click fail strict mode. Add via the editor instead.
  await openStepForEditing(page, name)
  await page.getByRole('button', { name: 'Add step…' }).click()
  await page.getByRole('menuitem', { name: 'In loop' }).click()
  await expect(addStepPanel(page)).toHaveCount(1)
  await selectCategoryAndStepType(page, 'Action', 'Python Script')
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(`${name} - loop body`)
  await fillCodeEditor(page, { value: 'print("processing item")' })
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

// ---------------------------------------------------------------------------
// Switch step
// ---------------------------------------------------------------------------

type SwitchCase = {
  condition: string
  label?: string
}

/**
 * Add a switch step with the given cases.
 *
 * The form opens with 2 default cases. This helper:
 * - Fills conditions from index 0 up to cases.length (adding extra paths as needed)
 * - Removes surplus default cases if cases.length < 2
 *
 * Each case switches the ExpressionBuilder to raw mode before filling the condition
 * string, matching the pattern used by addConditionStep.
 */
export async function addSwitchStepWithCases(page: Page, name: string, cases: SwitchCase[]) {
  if (cases.length === 0) throw new Error('addSwitchStepWithCases requires at least one case')

  await openAddStepPanel(page)
  await selectCategoryAndStepType(page, 'Logic', 'Switch')

  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(nameInput).toBeVisible({ timeout: 10_000 })
  await nameInput.fill(name)

  // The form defaults to 2 cases. Fill the visible ones first.
  const defaultCaseCount = 2

  /**
   * Fill one case, and do not return until the form has actually taken the value.
   *
   * The inputs are `react-hook-form` `Controller` fields, and "Add path" calls
   * `useFieldArray`'s `append`, which snapshots the current form state. A `fill`
   * whose `onChange` has not reached that state yet is therefore dropped by the
   * very next `append` — silently, and only for the case filled immediately
   * before it. That is exactly the shape of the CI failure: in the three-case
   * test, case index 1 arrived at the API as `""` while 0 and 2 were correct,
   * because 0 and 2 have other interactions after them and 1 does not.
   *
   * Asserting the value back closes the window: these are controlled inputs, so
   * the DOM only reads back the new value once React has re-rendered from form
   * state — if the change had not been committed, the re-render would have reset
   * the field.
   */
  const fillCase = async (i: number) => {
    await switchExpressionBuilderToRaw(page, i)

    const rawExpression = page.getByLabel(/Raw expression/i).nth(i)
    await rawExpression.fill(cases[i].condition)
    await expect(rawExpression).toHaveValue(cases[i].condition)

    const label = cases[i].label
    if (label) {
      const labelInput = page.getByLabel(`Path ${i + 1} name`)
      await labelInput.fill(label)
      await expect(labelInput).toHaveValue(label)
    }
  }

  for (let i = 0; i < Math.min(cases.length, defaultCaseCount); i++) {
    await fillCase(i)
  }

  // Add extra cases beyond the default 2
  for (let i = defaultCaseCount; i < cases.length; i++) {
    await page.getByRole('button', { name: 'Add path' }).click()
    await fillCase(i)
  }

  // Remove surplus default cases (working from the last index downward to avoid re-indexing)
  for (let i = defaultCaseCount; i > cases.length; i--) {
    await page.getByRole('button', { name: `Remove path ${i}` }).click()
  }

  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/**
 * Open a saved canvas step for editing and wait until a type-specific editor field is ready.
 *
 * Retries layout + click while the editor hydrates. Under CI load the click can
 * land during a React Flow viewport transform and be lost, so callers must not
 * use a bare `getByText(stepName).click()`.
 */
async function openSavedStepForEditing(page: Page, stepName: string, editorReady: (p: Page) => Promise<void>) {
  await triggerLayout(page)
  const stepElement = canvasStepNode(page, stepName)
  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(async () => {
    await expect(stepElement).toBeVisible({ timeout: 5_000 })
    await clickCanvasStepToOpenEditor(stepElement, stepName)
    await expect(nameInput).toHaveValue(stepName, { timeout: 5_000 })
    await editorReady(page)
  }).toPass({ timeout: 30_000, intervals: [500, 1_000, 2_000] })
}

/** Open a saved switch step on the canvas for editing. */
export async function openSwitchStepForEditing(page: Page, stepName: string) {
  await openSavedStepForEditing(page, stepName, async (p) => {
    await expect(p.getByLabel('Path 1 name')).toBeVisible({ timeout: 5_000 })
  })
}

// ---------------------------------------------------------------------------
// Schedule trigger
// ---------------------------------------------------------------------------

type ScheduleTriggerConfig = {
  /**
   * Defaults to 'interval' (Visual schedule builder).
   * 'continuous' is treated as 'interval' with no recurrence.
   */
  scheduleType?: 'interval' | 'continuous' | 'cron'
  /**
   * Frequency for interval mode. Maps to the Frequency dropdown.
   * Only used when scheduleType is 'interval'.
   */
  cadence?: 'daily' | 'weekly' | 'monthly' | 'annually'
  /**
   * Start date string (MM/DD/YYYY). Only used when scheduleType is 'interval'.
   * Defaults to '01/15/2030'.
   */
  startDate?: string
}

/**
 * Add a schedule trigger. Must be called on a fresh /workflow-builder/new page.
 *
 * 'continuous' scheduleType maps to interval mode with no recurring cadence.
 */
export async function addScheduleTrigger(page: Page, name: string, config?: ScheduleTriggerConfig) {
  await expect(page.getByRole('progressbar', { name: 'Loading' })).not.toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('heading', { name: /select a trigger step/i })).toBeVisible({ timeout: 10_000 })

  await page.getByRole('button', { name: 'Schedule trigger' }).click()

  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(nameInput).toBeVisible({ timeout: 10_000 })
  await nameInput.fill(name)

  // 'continuous' has no equivalent in the UI — map to 'interval' with no cadence
  const uiScheduleType = config?.scheduleType === 'continuous' ? 'interval' : (config?.scheduleType ?? 'interval')
  const scheduleExpressionSelect = page.getByLabel('Schedule expression', { exact: true })
  await expect(scheduleExpressionSelect).toBeVisible()
  // Schedule expression is a PatternFly MenuToggle — click to open, then select by option text
  const scheduleTypeLabels: Record<string, string> = {
    interval: 'Visual schedule builder',
    cron: 'Custom cron expression',
  }
  await scheduleExpressionSelect.click()
  await page.getByRole('option', { name: scheduleTypeLabels[uiScheduleType], exact: true }).click()

  if (uiScheduleType === 'interval') {
    const cadence = config?.cadence
    if (cadence) {
      const frequencyLabels: Record<string, string> = {
        daily: 'Daily',
        weekly: 'Weekly',
        monthly: 'Monthly',
        annually: 'Yearly',
      }
      await page.getByLabel('Frequency', { exact: true }).click()
      await page.getByRole('option', { name: frequencyLabels[cadence], exact: true }).click()
    }

    const startDate = config?.startDate ?? '01/15/2030'
    const startDateInput = page.getByLabel('Start date', { exact: true })
    await expect(startDateInput).toBeVisible()
    await startDateInput.fill(startDate)
  }

  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/** Open a saved schedule trigger on the canvas for editing. */
export async function openScheduleTriggerForEditing(page: Page, stepName: string) {
  await openSavedStepForEditing(page, stepName, async (p) => {
    await expect(p.getByLabel('Schedule expression', { exact: true })).toBeVisible({ timeout: 5_000 })
  })
}

/**
 * Wait until the Task Agent create form model selector finished loading integrations/models.
 * Create flow only — editing with a pre-selected model does not show the empty placeholder.
 */
export async function expectAiAgentModelSelectorReady(page: Page) {
  const form = page.getByTestId('ai-agent-step-form')
  await expect(form).toBeVisible({ timeout: 15_000 })
  const modelToggle = form.getByRole('button', { name: 'Model', exact: true })
  await expect(modelToggle).toBeEnabled({ timeout: 15_000 })
  await expect(async () => {
    await expect(form.getByPlaceholder('Select a model')).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 60_000, intervals: [500, 1_000, 2_000] })
}

/** Wait until the Task Agent create form and model selector have hydrated. */
export async function expectAiAgentStepFormReady(page: Page) {
  await expectAiAgentModelSelectorReady(page)
}

/** Open Task Agent from the add-step panel and wait for the form. */
export async function openTaskAgentStepCreateForm(page: Page) {
  const panel = await clickAddConnectedStep(page)
  await panel.getByRole('button', { name: 'Task Agent' }).click()
  await expectAiAgentStepFormReady(page)
}

/** Open a saved Task Agent step on the canvas for editing. */
export async function openAiAgentStepForEditing(page: Page, stepName: string) {
  await openSavedStepForEditing(page, stepName, async (p) => {
    await expect(p.getByTestId('ai-agent-step-form')).toBeVisible({ timeout: 5_000 })
    await expect(p.getByRole('button', { name: 'Model', exact: true })).toBeEnabled({ timeout: 5_000 })
  })
}

/** Open the model picker (single click — do not toggle again while waiting for options). */
export async function openAiAgentModelPicker(page: Page) {
  const modelToggle = page.getByRole('button', { name: 'Model', exact: true })
  await expect(modelToggle).toBeEnabled({ timeout: 15_000 })
  await modelToggle.click()
}

/**
 * Wait until each integration's group title and at least one model option are visible.
 * Matches `selectLlmCredential` group scoping; polls without re-opening the picker.
 */
export async function expectAiAgentIntegrationGroupsVisible(page: Page, integrationNames: string[]) {
  await expect(async () => {
    for (const name of integrationNames) {
      const groupTitle = page.getByText(name, { exact: true })
      await expect(groupTitle).toBeVisible({ timeout: 5_000 })
      const integrationGroup = groupTitle.locator('xpath=..')
      await expect(integrationGroup.getByRole('option')).not.toHaveCount(0, { timeout: 5_000 })
    }
  }).toPass({ timeout: 60_000, intervals: [500, 1_000, 2_000] })
}

// Form prompt / human tasks E2E helpers

export async function addFormPromptNode(page: Page, name: string) {
  await openFormPromptCreateForm(page)
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await closeStepEditorPanel(page)
}

/**
 * Enable continue-on-failure and route timeouts to the fallback branch (form_prompt Parameters tab).
 * Call while the form_prompt node editor is open.
 */

export async function addFormPromptNodeWithSubmittedBranch(page: Page, name: string) {
  await addFormPromptNode(page, name)
  await expect(page.getByText(name)).toBeVisible({ timeout: 5000 })

  await triggerLayout(page)
  await addScriptOnHandle(page, 'submitted', `${name} submitted path`, 'print("submitted")')

  // Fallback is optional and requires configureFormPromptFallbackRouting before connecting that handle.
}

// ---------------------------------------------------------------------------
// Control flow nodes
// ---------------------------------------------------------------------------

/**
 * Add a conditional node (v2 type: "condition") using the visual expression builder.
 * @param page - Playwright page object
 * @param name - Node name
 * @param config - Condition configuration
 * @param config.field - Field name to compare (e.g., "status")
 * @param config.operator - Comparison operator (default: "is equal to")
 * @param config.value - Value to compare against
 */

export async function configureFormPromptFallbackRouting(page: Page) {
  const enableLink = page.getByRole('button', { name: 'Enable continue on failure' })
  if (await enableLink.isVisible().catch(() => false)) {
    await enableLink.click()
  }
  const fallbackToggle = page.getByRole('button', { name: 'Fallback decision', exact: true })
  await expect(fallbackToggle).toBeEnabled({ timeout: 10_000 })
  await fallbackToggle.click()
  const visibleFallbackOption = page.getByRole('option', { name: 'Fallback path' }).filter({ visible: true })
  await expect(visibleFallbackOption).toHaveCount(1, { timeout: 10_000 })
  await visibleFallbackOption.click()
}

/**
 * Add a form prompt with a script step on the submitted branch (minimum wiring for save with default timeout behavior).
 */

export async function openFormPromptCreateForm(page: Page) {
  await openAddStepPanel(page)
  await selectHumanTaskStep(page, 'Form')
  const nameInput = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(nameInput).toBeVisible({ timeout: 10_000 })
}

/** Add a form prompt node (Human tasks → Form) without completing branches. */

export async function selectHumanTaskStep(page: Page, stepName: 'Approval' | 'Form') {
  const panel = addStepPanel(page)
  await panel.getByRole('button', { name: 'Human tasks', exact: true }).click()
  const humanTaskPanel = page.getByRole('region', { name: /select a human task step/i })
  await expect(humanTaskPanel).toBeVisible({ timeout: 10_000 })
  await humanTaskPanel.getByRole('button', { name: stepName, exact: true }).click()
}

// ---------------------------------------------------------------------------
// Trigger
// ---------------------------------------------------------------------------

/** Click "Add connected step" on an edge and wait for the add-node panel. */

export const addScriptOnHandle = addPythonScriptStepOnHandle
