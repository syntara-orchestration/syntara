/**
 * E2E Tests: Step type authoring denies with real roles and policies
 *
 * Unlike `step-type-readonly.spec.ts`, nothing here intercepts `authz/can_i`
 * or `step_types`: an admin composes a project role from the built-in
 * step-type deny policies and assigns it to an author in
 * one project only, so the backend's own verdicts drive the UI.
 *
 * Critical paths covered:
 * - In the denied project the add-step panel hides Bash Script, reveals it
 *   padlocked behind "Show restricted steps" with the permission tooltip, and
 *   keeps Python Script and REST API addable
 * - A fully restricted AAP Execution category opens with the mouse or keyboard
 *   and shows individual permission messages for its disabled templates
 * - In the denied project a saved workflow containing a Bash Script step opens
 *   read-only with the banner
 * - In the other project Bash Script is addable and a saved Bash Script workflow can be
 *   edited and saved
 * - "Import into current workflow" is refused in the denied project when the
 *   definition contains a Bash Script step, leaving the canvas unchanged, and
 *   succeeds in the other project
 *
 * Requires a real backend (`SYNTARA_E2E_SKIP_WEB_SERVER=1`): the mock API has
 * no policy engine behind `step_types`.
 */
import { writeFileSync } from 'node:fs'

import type { Browser, BrowserContext } from '@playwright/test'

import { test, type Page } from '../fixtures'
import { canvasStepNode } from '../helpers/canvas-interaction'
import {
  addStepPanel,
  buildUniqueName,
  clickAddConnectedStep,
  clickSaveAndWait,
  closeStepEditorPanel,
  expectCanvasStepTitleVisible,
  fillCodeEditor,
  openNewWorkflowBuilder,
  openWorkflowInBuilder,
} from '../helpers/workflows'
import { isSkipWebServerForPlaywrightTests } from '../playwrightWebServerEnv'
import { apiRequest, createProjectViaApi, deleteWorkflowViaApi, getAuthToken } from '../utils/api'
import {
  createRoleAssignmentViaApi,
  createRoleViaApi,
  deletePolicyViaApi,
  deleteRoleAssignmentViaApi,
  deleteRoleViaApi,
} from '../utils/api-rbac'

import {
  assignProjectRoleApi,
  createUserApi,
  deleteProjectApi,
  deleteProjectRoleAssignmentApi,
  deleteUserApi,
  expect,
  loginViaUI,
} from './fixtures'

const isRealBackend = isSkipWebServerForPlaywrightTests()

const PROJECT_DENIAL_MESSAGE = "Your assigned policies don't allow you to write one or more steps in this project."
const IMPORT_DENIAL_MESSAGE =
  "This workflow includes one or more steps that your assigned policies don't allow you to write."
const PROJECT_IMPORT_DENIAL_MESSAGE =
  "This workflow includes one or more steps that your assigned policies don't allow you to write in this project."
const STEP_TYPE_READ_ONLY_REASON =
  "This workflow contains step types that your assigned policies don't allow you to edit. Check your permissions."

type StepDef = { id: string; type: string; name: string; parameters: Record<string, unknown> }

const MANUAL_TRIGGER: StepDef = { id: 'trigger_1', type: 'manual_trigger', name: 'Manual trigger', parameters: {} }

function bashStep(name: string): StepDef {
  return { id: 'bash_1', type: 'script_bash', name, parameters: { code: 'echo hello' } }
}

function waitStep(name: string): StepDef {
  return { id: 'wait_1', type: 'wait', name, parameters: { duration: 1 } }
}

/** Everything a test creates, so `cleanup` can remove whatever setup got as far as creating. */
type Created = {
  projectIds: string[]
  userIds: string[]
  workflowIds: string[]
  roleAssignments: Array<{ projectId: string; id: string }>
  projectRoles: Array<{ projectId: string; id: string }>
  policyIds: string[]
  systemRole?: { id: string; assignmentId?: string }
}

function emptyCreated(): Created {
  return { projectIds: [], userIds: [], workflowIds: [], roleAssignments: [], projectRoles: [], policyIds: [] }
}

async function adminToken(app: Page): Promise<string> {
  const token = await getAuthToken(app)
  if (!token) throw new Error('No admin token')
  return token
}

async function createProject(app: Page, created: Created, prefix: string) {
  const name = buildUniqueName(prefix)
  const project = await createProjectViaApi(app, name)
  created.projectIds.push(project.id)
  return { id: project.id, name }
}

/** Create a project role from the given policies; returns its id for cleanup. */
async function createProjectRole(
  app: Page,
  created: Created,
  { projectId, name, policies }: { projectId: string; name: string; policies: string[] }
) {
  const resp = await apiRequest(app, 'post', `/projects/${projectId}/roles`, {
    token: await adminToken(app),
    data: { name, policies },
  })
  expect(resp.status(), await resp.text()).toBe(201)
  const role = (await resp.json()) as { id: string; name: string }
  created.projectRoles.push({ projectId, id: role.id })
  return role
}

async function assignProjectRole(
  app: Page,
  created: Created,
  { projectId, userId, roleName }: { projectId: string; userId: string; roleName: string }
) {
  const assignment = await assignProjectRoleApi({ page: app, projectId, userId, roleName })
  created.roleAssignments.push({ projectId, id: assignment.id })
  return assignment.id
}

/** Create a saved workflow in `projectId` as admin, with a manual trigger connected to `step`. */
async function createWorkflow(
  app: Page,
  created: Created,
  { projectId, name, step }: { projectId: string; name: string; step: StepDef }
) {
  const resp = await apiRequest(app, 'post', '/workflows', {
    token: await adminToken(app),
    data: {
      name,
      project_id: projectId,
      workflow_definition: {
        schema_version: '2.1.0',
        name,
        triggers: [MANUAL_TRIGGER],
        nodes: [step],
        edges: [{ from: MANUAL_TRIGGER.id, to: step.id }],
      },
    },
  })
  expect(resp.ok(), await resp.text()).toBeTruthy()
  const workflow = (await resp.json()) as { id: string }
  created.workflowIds.push(workflow.id)
  return { id: workflow.id, name }
}

async function cleanup(app: Page, created: Created): Promise<void> {
  const token = await getAuthToken(app)
  for (const id of created.workflowIds) await deleteWorkflowViaApi(app, id)
  if (token) {
    for (const { projectId, id } of created.roleAssignments) {
      await deleteProjectRoleAssignmentApi(app, token, projectId, id)
    }
    for (const { projectId, id } of created.projectRoles) {
      await apiRequest(app, 'delete', `/projects/${projectId}/roles/${id}`, { token })
    }
  }
  if (created.systemRole?.assignmentId) await deleteRoleAssignmentViaApi(app, created.systemRole.assignmentId)
  if (created.systemRole) await deleteRoleViaApi(app, created.systemRole.id)
  for (const id of created.policyIds) await deletePolicyViaApi(app, id)
  for (const id of created.userIds) await deleteUserApi(app, id)
  for (const id of created.projectIds) await deleteProjectApi(app, id)
}

async function createBashDenyPolicy(app: Page, created: Created, projectId?: string) {
  const response = await apiRequest(app, 'post', '/policies', {
    token: await adminToken(app),
    data: {
      name: buildUniqueName('deny-bash-step'),
      ...(projectId ? { project_id: projectId } : {}),
      statements: [
        {
          effect: 'deny',
          actions: ['step_type:write'],
          scope: projectId ? 'project' : 'any',
          conditions: { resource_labels: { kind: 'script_bash' } },
        },
      ],
    },
  })
  expect(response.ok(), await response.text()).toBeTruthy()
  const policy = (await response.json()) as { id: string; name: string }
  created.policyIds.push(policy.id)
  return policy.name
}

/**
 * Two projects and a non-admin author with the built-in `project-user` role in
 * both. A project role holding a Bash Script deny and any additional denies
 * is assigned to the author in project A alone.
 */
async function setUpProjectScopedBashDeny(app: Page, created: Created, extraDenyPolicies: string[] = []) {
  const projectA = await createProject(app, created, 'step-deny-a')
  const projectB = await createProject(app, created, 'step-deny-b')

  const author = await createUserApi(app, buildUniqueName('step-deny-author'))
  created.userIds.push(author.id)
  await assignProjectRole(app, created, { projectId: projectA.id, userId: author.id, roleName: 'project-user' })
  await assignProjectRole(app, created, { projectId: projectB.id, userId: author.id, roleName: 'project-user' })

  const denyPolicy = await createBashDenyPolicy(app, created, projectA.id)
  const denyRole = await createProjectRole(app, created, {
    projectId: projectA.id,
    name: buildUniqueName('no-bash'),
    policies: [denyPolicy, ...extraDenyPolicies],
  })
  const denyAssignmentId = await assignProjectRole(app, created, {
    projectId: projectA.id,
    userId: author.id,
    roleName: denyRole.name,
  })

  return { projectA, projectB, author, denyAssignmentId }
}

async function openAuthorPage(browser: Browser, username: string) {
  const context = await browser.newContext()
  const page = await context.newPage()
  await loginViaUI(page, username)
  return { context, page }
}

/** Open a new workflow in `projectId`, add a manual trigger, and open the Add step palette. */
async function openStepPalette(page: Page, projectId: string) {
  await openNewWorkflowBuilder(page, { projectId })
  await expect(page.getByRole('heading', { name: 'Select a trigger step' })).toBeVisible()
  await page.getByRole('button', { name: 'Manual trigger' }).click()
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Manual trigger')
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Create', exact: true })).not.toBeAttached()

  return clickAddConnectedStep(page)
}

/** Write a workflow definition with one Bash Script step to a file the import control can read. */
function writeBashImportFile(name: string): string {
  const filePath = test.info().outputPath(`${name}.json`)
  writeFileSync(
    filePath,
    JSON.stringify({
      schema_version: '2.1.0',
      name,
      triggers: [MANUAL_TRIGGER],
      nodes: [bashStep('Imported Bash step')],
      edges: [{ from: MANUAL_TRIGGER.id, to: 'bash_1' }],
    })
  )
  return filePath
}

/**
 * Run `open`, which loads the builder for a workflow in `projectId`, and wait for that project's
 * step-type permissions. The canvas refuses every import until they have loaded, which would
 * hide the refusal this spec is about and fail the import that should succeed.
 */
async function openWithStepPermissions(page: Page, projectId: string, open: () => Promise<void>) {
  const permissions = page.waitForResponse(
    (response) => response.url().includes('/step_types') && response.url().includes(projectId) && response.ok()
  )
  await open()
  await permissions
}

async function chooseImportFile(page: Page, filePath: string) {
  await page.getByRole('button', { name: 'Workflow actions' }).click()
  await page.getByRole('menuitem', { name: 'Import workflow' }).click()
  await page.locator('input[type="file"][accept=".json"]').setInputFiles(filePath)
}

async function importIntoCurrentWorkflow(page: Page, filePath: string) {
  await chooseImportFile(page, filePath)

  const dialog = page.getByRole('dialog', { name: 'Import workflow?' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('radio', { name: /Import into current workflow/ }).click()
  await dialog.getByRole('button', { name: 'Import workflow' }).click()
  return dialog
}

async function expectNewWorkflowImportDenied(page: Page, description: string) {
  const dialog = page.getByRole('dialog', { name: 'Import workflow?' })
  await dialog.getByRole('radio', { name: 'Import as new workflow' }).click()
  await dialog.getByRole('button', { name: 'Import workflow' }).click()
  const alert = page
    .getByRole('heading', { name: /Cannot import as a new workflow/, includeHidden: true })
    .locator('..')
  await expect(alert.getByText(description, { exact: true })).toBeVisible()
  await expect(dialog).toBeVisible()
}

test.describe('Step type deny with a real project role', () => {
  test.skip(!isRealBackend, 'Needs the real backend policy engine; the mock API does not evaluate step-type denies')

  test('in the denied project Bash Script is hidden, then shown padlocked with the permission tooltip', async ({
    app,
    browser,
  }) => {
    const created = emptyCreated()
    let authorContext: BrowserContext | undefined

    try {
      const setup = await setUpProjectScopedBashDeny(app, created)
      const { context, page } = await openAuthorPage(browser, setup.author.username)
      authorContext = context

      // Bash Script is hidden by default, then shown padlocked; Python Script and REST API stay addable.
      const hiddenCountText = '1 restricted step type is hidden.'
      const palette = await openStepPalette(page, setup.projectA.id)
      await expect(palette.getByText(hiddenCountText, { exact: true })).toBeVisible()
      await palette.getByRole('button', { name: 'Action', exact: true }).click()
      const actionList = addStepPanel(page)
      const scriptSteps = ['Python Script', 'REST API'].map((name) =>
        actionList.getByRole('button', { name, exact: true })
      )
      for (const step of scriptSteps) {
        await expect(step).toBeVisible()
        await expect(step).not.toHaveAttribute('aria-disabled', 'true')
      }
      await expect(actionList.getByRole('button', { name: 'Bash Script', exact: true })).toHaveCount(0)
      await expect(actionList.getByText(hiddenCountText, { exact: true })).toBeVisible()

      // The switch's toggle track covers its input, so click the label as a user would.
      await actionList.getByText('Show restricted steps', { exact: true }).click()
      await expect(actionList.getByRole('switch', { name: 'Show restricted steps' })).toBeChecked()
      await expect(actionList.getByText(hiddenCountText, { exact: true })).toHaveCount(0)
      const bash = actionList.getByRole('button', { name: 'Bash Script', exact: true })
      await expect(bash).toHaveAttribute('aria-disabled', 'true')
      await expect(bash.getByTestId('step-type-lock-icon')).toBeVisible()
      await bash.hover()
      await expect(page.getByRole('tooltip')).toHaveText(PROJECT_DENIAL_MESSAGE)
      for (const step of scriptSteps) await expect(step).not.toHaveAttribute('aria-disabled', 'true')
      await actionList.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(addStepPanel(page).getByRole('switch', { name: 'Show restricted steps' })).toBeChecked()
    } finally {
      // A timed-out test may already have torn the context down; still attempt the API cleanup.
      await authorContext?.close().catch(() => undefined)
      await cleanup(app, created)
    }
  })

  test('a locked AAP category opens with click, Enter, and Space while its templates stay disabled', async ({
    app,
    browser,
  }) => {
    const created = emptyCreated()
    let authorContext: BrowserContext | undefined

    try {
      const setup = await setUpProjectScopedBashDeny(app, created, [
        'step_type:write:project:deny:aap_job_template',
        'step_type:write:project:deny:aap_workflow_job_template',
      ])
      const { context, page } = await openAuthorPage(browser, setup.author.username)
      authorContext = context

      const palette = await openStepPalette(page, setup.projectA.id)
      await expect(palette.getByText('3 restricted step types are hidden.', { exact: true })).toBeVisible()
      const category = palette.getByRole('button', { name: 'AAP Execution', exact: true })
      await expect(category).toHaveCount(0)
      await palette.getByText('Show restricted steps', { exact: true }).click()
      await expect(category.getByTestId('step-type-lock-icon')).toBeVisible()
      await category.hover()
      await expect(page.getByRole('tooltip')).toHaveText(PROJECT_DENIAL_MESSAGE)

      const aapList = page.getByRole('region', { name: 'Select an AAP execution step', exact: true })
      await category.click()
      for (const name of ['Launch AAP job template', 'Launch AAP workflow template']) {
        const template = aapList.getByRole('button', { name, exact: true })
        await expect(template).toHaveAttribute('aria-disabled', 'true')
        await template.hover()
        await expect(page.getByRole('tooltip')).toHaveText(PROJECT_DENIAL_MESSAGE)
        await template.click({ force: true })
        await template.press('Enter')
        await template.press('Space')
        await expect(aapList).toBeVisible()
        await expect(page.getByRole('button', { name: 'Create', exact: true })).toHaveCount(0)
      }

      for (const key of ['Enter', 'Space']) {
        await aapList.getByRole('button', { name: 'Back', exact: true }).click()
        await category.press(key)
        await expect(aapList.getByRole('switch', { name: 'Show restricted steps' })).toBeChecked()
      }
      await aapList.getByText('Show restricted steps', { exact: true }).click()
      await expect(aapList.getByText('2 restricted step types are hidden.', { exact: true })).toBeVisible()
    } finally {
      await authorContext?.close().catch(() => undefined)
      await cleanup(app, created)
    }
  })

  test('in the denied project a saved workflow with a Bash Script step opens read-only', async ({ app, browser }) => {
    const created = emptyCreated()
    let authorContext: BrowserContext | undefined

    try {
      const setup = await setUpProjectScopedBashDeny(app, created)
      const bashInA = await createWorkflow(app, created, {
        projectId: setup.projectA.id,
        name: buildUniqueName('step-deny-bash-a'),
        step: bashStep('Seeded Bash step'),
      })
      const { context, page } = await openAuthorPage(browser, setup.author.username)
      authorContext = context

      await openWorkflowInBuilder(page, bashInA.name, bashInA.id)
      await expect(page.getByText('You are viewing this workflow in read-only mode.')).toBeVisible()
      const permissionsLink = page.getByRole('link', { name: 'permissions', exact: true })
      await expect(permissionsLink.locator('..')).toHaveText(STEP_TYPE_READ_ONLY_REASON)
      await expect(permissionsLink).toHaveAttribute('href', '/my-profile/permissions')
      await expect(page.getByRole('textbox', { name: 'Workflow name' })).toBeDisabled()
      await expect(page.getByRole('button', { name: 'Add step' })).toHaveAttribute('aria-disabled', 'true')
      await expect(page.getByRole('button', { name: 'Save workflow' })).toHaveAttribute('aria-disabled', 'true')
      const projectLabel = page.getByText(`Project: ${setup.projectA.name}`, { exact: true })
      await expect(projectLabel).toBeVisible()

      await deleteProjectRoleAssignmentApi(app, await adminToken(app), setup.projectA.id, setup.denyAssignmentId)
      await page.reload()
      await expect(page.getByRole('textbox', { name: 'Workflow name' })).toBeEnabled()
      await expect(projectLabel).toBeVisible()
    } finally {
      // A timed-out test may already have torn the context down; still attempt the API cleanup.
      await authorContext?.close().catch(() => undefined)
      await cleanup(app, created)
    }
  })

  test('in the other project Bash Script is addable and a saved Bash Script workflow can be edited and saved', async ({
    app,
    browser,
  }) => {
    const created = emptyCreated()
    let authorContext: BrowserContext | undefined

    try {
      // The deny is still assigned in project A, so this proves it does not reach project B.
      const setup = await setUpProjectScopedBashDeny(app, created)
      const bashInB = await createWorkflow(app, created, {
        projectId: setup.projectB.id,
        name: buildUniqueName('step-deny-bash-b'),
        step: bashStep('Seeded Bash step'),
      })
      const { context, page } = await openAuthorPage(browser, setup.author.username)
      authorContext = context

      // Bash Script is addable with no restriction switch.
      const palette = await openStepPalette(page, setup.projectB.id)
      await expect(palette.getByRole('switch', { name: 'Show restricted steps' })).toHaveCount(0)
      await palette.getByRole('button', { name: 'Action', exact: true }).click()
      const actionList = addStepPanel(page)
      const bash = actionList.getByRole('button', { name: 'Bash Script', exact: true })
      await expect(bash).toBeVisible()
      await expect(bash).not.toHaveAttribute('aria-disabled', 'true')
      await expect(actionList.getByRole('switch', { name: 'Show restricted steps' })).toHaveCount(0)

      // The saved Bash Script workflow is editable: add another Bash Script step and save.
      await openWorkflowInBuilder(page, bashInB.name, bashInB.id)
      const panel = await clickAddConnectedStep(page)
      await panel.getByRole('button', { name: 'Action', exact: true }).click()
      await addStepPanel(page).getByRole('button', { name: 'Bash Script', exact: true }).click()
      await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Author Bash step')
      await fillCodeEditor(page, { value: 'echo author' })
      await page.getByRole('button', { name: 'Create', exact: true }).click()
      await closeStepEditorPanel(page)
      await expectCanvasStepTitleVisible(page, 'Author Bash step')
      await clickSaveAndWait(page)
      await expect(page.getByText(STEP_TYPE_READ_ONLY_REASON, { exact: false })).toHaveCount(0)
    } finally {
      // A timed-out test may already have torn the context down; still attempt the API cleanup.
      await authorContext?.close().catch(() => undefined)
      await cleanup(app, created)
    }
  })

  test('importing a definition with a Bash Script step into the current workflow is refused only where Bash Script is denied', async ({
    app,
    browser,
  }) => {
    const created = emptyCreated()
    let authorContext: BrowserContext | undefined
    const importName = buildUniqueName('step-deny-import')
    const importFile = writeBashImportFile(importName)

    try {
      const setup = await setUpProjectScopedBashDeny(app, created)
      const waitInA = await createWorkflow(app, created, {
        projectId: setup.projectA.id,
        name: buildUniqueName('step-deny-wait-a'),
        step: waitStep('Seeded wait'),
      })
      const waitInB = await createWorkflow(app, created, {
        projectId: setup.projectB.id,
        name: buildUniqueName('step-deny-wait-b'),
        step: waitStep('Seeded wait'),
      })

      const { context, page } = await openAuthorPage(browser, setup.author.username)
      authorContext = context

      // Project A: the import is refused and the canvas keeps its steps and name.
      await openWithStepPermissions(page, setup.projectA.id, () =>
        openWorkflowInBuilder(page, waitInA.name, waitInA.id)
      )
      await expect(page.getByRole('textbox', { name: 'Workflow name' })).toBeEnabled()
      const dialogA = await importIntoCurrentWorkflow(page, importFile)
      await expect(page.getByText('Cannot import into this workflow')).toBeVisible()
      await expect(page.getByText(PROJECT_IMPORT_DENIAL_MESSAGE, { exact: true })).toBeVisible()
      await expectNewWorkflowImportDenied(page, PROJECT_IMPORT_DENIAL_MESSAGE)
      await dialogA.getByRole('button', { name: 'Cancel' }).click()
      await expect(dialogA).not.toBeVisible()
      await expectCanvasStepTitleVisible(page, 'Seeded wait')
      await expect(canvasStepNode(page, 'Imported Bash step')).toHaveCount(0)
      await expect(page.getByRole('textbox', { name: 'Workflow name' })).toHaveValue(waitInA.name)

      // Project B: the same import replaces the canvas.
      await openWithStepPermissions(page, setup.projectB.id, () =>
        openWorkflowInBuilder(page, waitInB.name, waitInB.id)
      )
      await expect(page.getByRole('textbox', { name: 'Workflow name' })).toBeEnabled()
      const dialogB = await importIntoCurrentWorkflow(page, importFile)
      await expect(dialogB).not.toBeVisible()
      await expectCanvasStepTitleVisible(page, 'Imported Bash step')
      await expect(page.getByRole('textbox', { name: 'Workflow name' })).toHaveValue(importName)
      await expect(page.getByText('Cannot import into this workflow')).toHaveCount(0)
    } finally {
      // A timed-out test may already have torn the context down; still attempt the API cleanup.
      await authorContext?.close().catch(() => undefined)
      await cleanup(app, created)
    }
  })

  test('importing a definition with a Bash Script step onto a new workflow is refused only where Bash Script is denied', async ({
    app,
    browser,
  }) => {
    const created = emptyCreated()
    let authorContext: BrowserContext | undefined
    const importName = buildUniqueName('step-deny-import-new')
    const importFile = writeBashImportFile(importName)

    try {
      const setup = await setUpProjectScopedBashDeny(app, created)
      const { context, page } = await openAuthorPage(browser, setup.author.username)
      authorContext = context

      // Project A: a new workflow has no confirmation dialog, so the import is refused straight away
      // and nothing lands on the canvas.
      await openWithStepPermissions(page, setup.projectA.id, () =>
        openNewWorkflowBuilder(page, { projectId: setup.projectA.id })
      )
      await chooseImportFile(page, importFile)
      await expect(page.getByText('Cannot import as a new workflow')).toBeVisible()
      await expect(page.getByText(PROJECT_IMPORT_DENIAL_MESSAGE, { exact: true })).toBeVisible()
      await expect(canvasStepNode(page, 'Imported Bash step')).toHaveCount(0)
      await expect(page.getByRole('textbox', { name: 'Workflow name' })).not.toHaveValue(importName)

      // Project B: the same import fills the new workflow's canvas.
      await openWithStepPermissions(page, setup.projectB.id, () =>
        openNewWorkflowBuilder(page, { projectId: setup.projectB.id })
      )
      await chooseImportFile(page, importFile)
      await expectCanvasStepTitleVisible(page, 'Imported Bash step')
      await expect(page.getByRole('textbox', { name: 'Workflow name' })).toHaveValue(importName)
      await expect(page.getByText('Cannot import as a new workflow')).toHaveCount(0)
    } finally {
      // A timed-out test may already have torn the context down; still attempt the API cleanup.
      await authorContext?.close().catch(() => undefined)
      await cleanup(app, created)
    }
  })

  for (const scope of ['system', 'mixed']) {
    test(`both import targets use generic copy for a ${scope} denial`, async ({ app, browser }) => {
      const created = emptyCreated()
      let authorContext: BrowserContext | undefined
      const importFile = writeBashImportFile(buildUniqueName('step-deny-import-scope'))

      try {
        const setup = await setUpProjectScopedBashDeny(app, created)
        const waitWorkflow = await createWorkflow(app, created, {
          projectId: setup.projectA.id,
          name: buildUniqueName('step-deny-wait'),
          step: waitStep('Seeded wait'),
        })
        const denyPolicy = await createBashDenyPolicy(app, created)
        const role = await createRoleViaApi(app, {
          name: buildUniqueName('no-bash-anywhere'),
          policies: [denyPolicy],
        })
        if (!role) throw new Error('System deny role was not created')
        created.systemRole = { id: role.id }
        const assignment = await createRoleAssignmentViaApi(app, {
          principal_id: setup.author.id,
          role_name: role.name,
        })
        created.systemRole.assignmentId = assignment.id
        if (scope === 'system') {
          await deleteProjectRoleAssignmentApi(app, await adminToken(app), setup.projectA.id, setup.denyAssignmentId)
        }

        const { context, page } = await openAuthorPage(browser, setup.author.username)
        authorContext = context
        await openWithStepPermissions(page, setup.projectA.id, () =>
          openWorkflowInBuilder(page, waitWorkflow.name, waitWorkflow.id)
        )
        const dialog = await importIntoCurrentWorkflow(page, importFile)
        await expect(page.getByText('Cannot import into this workflow')).toBeVisible()
        await expect(page.getByText(IMPORT_DENIAL_MESSAGE, { exact: true })).toBeVisible()
        await expectNewWorkflowImportDenied(page, IMPORT_DENIAL_MESSAGE)
        await dialog.getByRole('button', { name: 'Cancel' }).click()
        await expectCanvasStepTitleVisible(page, 'Seeded wait')
        await expect(canvasStepNode(page, 'Imported Bash step')).toHaveCount(0)
      } finally {
        await authorContext?.close().catch(() => undefined)
        await cleanup(app, created)
      }
    })
  }
})
