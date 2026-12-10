import { test, expect, toAppUrl, type Page } from './fixtures'
import { buildUniqueName, openWorkflowInBuilder } from './helpers/workflows'
import {
  apiRequest,
  ensureProject,
  getAuthToken,
  createProjectViaApi,
  deleteProjectViaApi,
  deleteWorkflowViaApi,
  publishWorkflowViaApi,
} from './utils/api'

const STEP_TYPE_DENIAL_MESSAGE =
  "This workflow contains step types that your assigned policies don't allow you to edit."

function waitWorkflowDefinition(name: string, duration = 1) {
  return {
    schema_version: '2.0.0',
    name,
    triggers: [{ id: 'trigger', type: 'manual_trigger', name: 'Manual trigger', parameters: {} }],
    nodes: [{ id: 'wait', type: 'wait', name: 'Wait', parameters: { duration } }],
    edges: [{ from: 'trigger', to: 'wait' }],
  }
}

async function createWaitWorkflow(app: Page, name: string, projectId?: string) {
  const token = await getAuthToken(app)
  const project = projectId ? { id: projectId } : await ensureProject(app)
  if (!token || !project) throw new Error('Workflow setup requires an authenticated project')
  const response = await apiRequest(app, 'post', '/workflows', {
    token,
    data: { name, project_id: project.id, workflow_definition: waitWorkflowDefinition(name) },
  })
  expect(response.ok()).toBeTruthy()
  const workflow = (await response.json()) as { id: string; current_version: number }
  return { id: workflow.id, versionNumber: workflow.current_version }
}

async function denyWaitSteps(app: Page) {
  await app.route('**/api/v1/authz/can_i', async (route) => {
    const body = route.request().postDataJSON() as {
      resource_type?: string
      resource_labels?: { kind?: string }
    }
    if (body.resource_type === 'step_type' && body.resource_labels?.kind === 'wait') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          allowed: false,
          denied: true,
          denied_by: 'no-waits',
          denial_reason: 'policy_deny',
          denied_scope: 'project',
          denied_project: 'payments',
        }),
      })
      return
    }
    await route.continue()
  })
}

async function expectWaitFormIsViewOnly(app: Page) {
  await expect(app.getByRole('button', { name: 'Close step editor' })).toBeVisible()
  await expect(app.getByRole('textbox', { name: 'Name', exact: true })).toBeDisabled()
  await expect(app.getByLabel('Seconds', { exact: true })).toBeDisabled()
  await expect(app.getByLabel('Seconds', { exact: true })).toHaveValue('1')
  await expect(app.getByRole('button', { name: 'Update', exact: true })).toHaveCount(0)
  await expect(app.getByRole('button', { name: 'Run step', exact: true })).toHaveCount(0)
  await expect(app.getByRole('button', { name: 'Step actions menu' })).toHaveCount(0)
}

test.describe('Step-type read-only workflow actions', { tag: '@pr-check' }, () => {
  test('a blocked saved step type keeps the workflow viewable but read-only', async ({ app }) => {
    const workflowName = buildUniqueName('step-type-readonly-builder')
    let workflowId: string | undefined

    try {
      const workflow = await createWaitWorkflow(app, workflowName)
      workflowId = workflow.id
      await publishWorkflowViaApi(app, workflow.id, workflow.versionNumber)

      let permissionCheckUnavailable = true
      await app.route('**/api/v1/authz/can_i', async (route) => {
        const body = route.request().postDataJSON() as {
          resource_type?: string
          resource_labels?: { kind?: string }
        }
        if (body.resource_type === 'step_type' && body.resource_labels?.kind === 'wait') {
          if (permissionCheckUnavailable) {
            await route.fulfill({ status: 503, json: { detail: 'Temporarily unavailable' } })
            return
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              allowed: false,
              denied: true,
              denied_by: 'no-waits',
              denial_reason: 'policy_deny',
              denied_scope: 'project',
              denied_project: 'payments',
            }),
          })
          return
        }
        await route.continue()
      })

      await openWorkflowInBuilder(app, workflowName, workflow.id)

      const checkError = 'Unable to check step-type permissions.'
      await expect(app.getByRole('status').filter({ hasText: checkError })).toHaveText(checkError)
      await expect(app.getByText('Danger alert:')).toHaveCount(1)
      permissionCheckUnavailable = false
      await app.getByRole('button', { name: 'Retry permission check' }).click()
      await expect(app.getByRole('status').filter({ hasText: 'Editing is unavailable.' })).toHaveText(
        'Editing is unavailable. This workflow is read-only.'
      )
      await expect(app.getByText('You are viewing this workflow in read-only mode.')).toBeVisible()
      const permissionsLink = app.getByRole('link', { name: 'permissions', exact: true })
      await expect(permissionsLink.locator('..')).toHaveText(`${STEP_TYPE_DENIAL_MESSAGE} Check your permissions.`)
      await expect(permissionsLink).toHaveAttribute('href', '/my-profile/permissions')
      await expect(app.getByRole('textbox', { name: 'Workflow name' })).toBeDisabled()
      await expect(app.getByRole('button', { name: 'Add step' })).toHaveAttribute('aria-disabled', 'true')
      const save = app.getByRole('button', { name: 'Save workflow' })
      await expect(save).toHaveAttribute('aria-disabled', 'true')
      await save.hover()
      await expect(app.getByRole('tooltip')).toHaveText(STEP_TYPE_DENIAL_MESSAGE)
      await expect(app.getByRole('button', { name: 'Publish workflow' })).toHaveAttribute('aria-disabled', 'true')
      await expect(app.getByRole('button', { name: 'Run', exact: true })).toBeEnabled()

      await app.getByRole('button', { name: 'Workflow actions' }).click()
      await app.getByRole('menuitem', { name: 'Version history' }).click()
      await app
        .getByRole('listitem')
        .filter({
          has: app.getByRole('button', { name: `Actions for version ${workflow.versionNumber}`, exact: true }),
        })
        .click()
      const restore = app.getByRole('button', { name: 'Restore version' })
      const back = app.getByRole('button', { name: 'Back to editor' })
      const reason = 'You can’t restore this version because you don’t have permission to edit one or more steps.'
      await expect(restore).toBeVisible()
      await expect(restore).toHaveAttribute('aria-disabled', 'true')
      await back.focus()
      await app.keyboard.press('Shift+Tab')
      await expect(restore).toBeFocused()
      await expect(app.getByRole('tooltip')).toHaveText(reason)
      await app.keyboard.press('Enter')
      await expect(app.getByRole('dialog', { name: /restore/i })).toHaveCount(0)
      await back.focus()
      await restore.hover()
      await expect(app.getByRole('tooltip')).toHaveText(reason)

      await back.click()
      await permissionsLink.press('Enter')
      await expect(app).toHaveURL(toAppUrl('/my-profile/permissions'))
      await expect(app.getByRole('heading', { level: 1, name: 'My Profile' })).toBeVisible()
      await expect(app.getByRole('tab', { name: 'Permissions', exact: true, selected: true })).toBeVisible()
    } finally {
      if (workflowId) await deleteWorkflowViaApi(app, workflowId)
    }
  })

  test('a step of a read-only workflow opens for viewing with its fields disabled', async ({ app }) => {
    const workflowName = buildUniqueName('step-type-readonly-view-step')
    let workflowId: string | undefined

    try {
      const workflow = await createWaitWorkflow(app, workflowName)
      workflowId = workflow.id
      await denyWaitSteps(app)

      await openWorkflowInBuilder(app, workflowName, workflow.id)
      await expect(app.getByText('You are viewing this workflow in read-only mode.')).toBeVisible()
      await expect(app.getByRole('button', { name: 'Edit Wait', exact: true })).toHaveCount(0)
      await expect(app.getByRole('button', { name: 'Step actions menu' })).toHaveCount(0)

      await app.getByRole('button', { name: 'View Wait', exact: true }).click()
      await expectWaitFormIsViewOnly(app)
      await expect(
        app.getByText(
          'This step is read-only because your permissions restrict editing some step types in this workflow.'
        )
      ).toBeVisible()
      await expect(app.getByText('You are viewing this workflow in read-only mode.')).toHaveCount(0)
      await expect(app.getByRole('button', { name: 'Save workflow' })).toHaveAttribute('aria-disabled', 'true')

      await app.getByRole('button', { name: 'Close step editor' }).click()
      await expect(app.getByText('You are viewing this workflow in read-only mode.')).toBeVisible()
    } finally {
      if (workflowId) await deleteWorkflowViaApi(app, workflowId)
    }
  })

  test('a step of a previous version opens for viewing with its fields disabled', async ({ app }) => {
    const workflowName = buildUniqueName('previous-version-view-step')
    let workflowId: string | undefined

    try {
      const workflow = await createWaitWorkflow(app, workflowName)
      workflowId = workflow.id
      const update = await apiRequest(app, 'patch', `/workflows/${workflow.id}`, {
        data: { workflow_definition: waitWorkflowDefinition(workflowName, 2) },
      })
      expect(update.ok()).toBeTruthy()

      // Hold the previous version back: until it arrives, the canvas still shows the latest draft's steps.
      let releaseVersion = () => {}
      const versionReleased = new Promise<void>((resolve) => {
        releaseVersion = resolve
      })
      await app.route(`**/workflows/${workflow.id}/versions/${workflow.versionNumber}`, async (route) => {
        await versionReleased
        await route.continue()
      })

      await openWorkflowInBuilder(app, workflowName, workflow.id)
      await app.getByRole('button', { name: 'Workflow actions' }).click()
      await app.getByRole('menuitem', { name: 'Version history' }).click()
      await app
        .getByRole('listitem')
        .filter({
          has: app.getByRole('button', { name: `Actions for version ${workflow.versionNumber}`, exact: true }),
        })
        .click()
      await expect(app.getByRole('button', { name: 'Restore version' })).toBeVisible()
      await expect(app.getByRole('button', { name: 'Edit Wait', exact: true })).toHaveCount(0)
      await expect(app.getByRole('button', { name: 'Step actions menu' })).toHaveCount(0)
      await expect(app.getByRole('button', { name: 'View Wait', exact: true })).toHaveCount(0)

      releaseVersion()
      await app.getByRole('button', { name: 'View Wait', exact: true }).click()
      await expect(
        app.getByText('You are viewing a previous version. Return to the editor to make changes.')
      ).toBeVisible()
      await expectWaitFormIsViewOnly(app)
    } finally {
      if (workflowId) await deleteWorkflowViaApi(app, workflowId)
    }
  })

  test('a step of a read-only workflow opens for viewing with its fields disabled', async ({ app }) => {
    const workflowName = buildUniqueName('step-type-readonly-view-step')
    let workflowId: string | undefined

    try {
      const workflow = await createWaitWorkflow(app, workflowName)
      workflowId = workflow.id
      await denyWaitSteps(app)

      await openWorkflowInBuilder(app, workflowName, workflow.id)
      await expect(app.getByText('You are viewing this workflow in read-only mode.')).toBeVisible()
      await expect(app.getByRole('button', { name: 'Edit Wait', exact: true })).toHaveCount(0)
      await expect(app.getByRole('button', { name: 'Step actions menu' })).toHaveCount(0)

      await app.getByRole('button', { name: 'View Wait', exact: true }).click()
      await expectWaitFormIsViewOnly(app)
      await expect(app.getByRole('button', { name: 'Save workflow' })).toHaveAttribute('aria-disabled', 'true')
    } finally {
      if (workflowId) await deleteWorkflowViaApi(app, workflowId)
    }
  })

  test('a step of a previous version opens for viewing with its fields disabled', async ({ app }) => {
    const workflowName = buildUniqueName('previous-version-view-step')
    let workflowId: string | undefined

    try {
      const workflow = await createWaitWorkflow(app, workflowName)
      workflowId = workflow.id
      const update = await apiRequest(app, 'patch', `/workflows/${workflow.id}`, {
        data: { workflow_definition: waitWorkflowDefinition(workflowName, 2) },
      })
      expect(update.ok()).toBeTruthy()

      // Hold the previous version back: until it arrives, the canvas still shows the latest draft's steps.
      let releaseVersion = () => {}
      const versionReleased = new Promise<void>((resolve) => {
        releaseVersion = resolve
      })
      await app.route(`**/workflows/${workflow.id}/versions/${workflow.versionNumber}`, async (route) => {
        await versionReleased
        await route.continue()
      })

      await openWorkflowInBuilder(app, workflowName, workflow.id)
      await app.getByRole('button', { name: 'Workflow actions' }).click()
      await app.getByRole('menuitem', { name: 'Version history' }).click()
      await app
        .getByRole('listitem')
        .filter({
          has: app.getByRole('button', { name: `Actions for version ${workflow.versionNumber}`, exact: true }),
        })
        .click()
      await expect(app.getByRole('button', { name: 'Restore version' })).toBeVisible()
      await expect(app.getByRole('button', { name: 'Edit Wait', exact: true })).toHaveCount(0)
      await expect(app.getByRole('button', { name: 'Step actions menu' })).toHaveCount(0)
      await expect(app.getByRole('button', { name: 'View Wait', exact: true })).toHaveCount(0)

      releaseVersion()
      await app.getByRole('button', { name: 'View Wait', exact: true }).click()
      await expect(
        app.getByText('You are viewing a previous version. Return to the editor to make changes.')
      ).toBeVisible()
      await expectWaitFormIsViewOnly(app)
    } finally {
      if (workflowId) await deleteWorkflowViaApi(app, workflowId)
    }
  })

  test('step-type permissions stay scoped to each workflow project in the list menu', async ({ app }) => {
    const deniedProjectName = buildUniqueName('step-type-denied-project')
    const allowedProjectName = buildUniqueName('step-type-allowed-project')
    const deniedWorkflowName = buildUniqueName('step-type-denied-workflow')
    const allowedWorkflowName = buildUniqueName('step-type-allowed-workflow')
    let deniedProjectId: string | undefined
    let allowedProjectId: string | undefined
    let deniedWorkflowId: string | undefined
    let allowedWorkflowId: string | undefined

    try {
      const deniedProject = await createProjectViaApi(app, deniedProjectName)
      deniedProjectId = deniedProject.id
      const allowedProject = await createProjectViaApi(app, allowedProjectName)
      allowedProjectId = allowedProject.id
      const deniedWorkflow = await createWaitWorkflow(app, deniedWorkflowName, deniedProject.id)
      deniedWorkflowId = deniedWorkflow.id
      const allowedWorkflow = await createWaitWorkflow(app, allowedWorkflowName, allowedProject.id)
      allowedWorkflowId = allowedWorkflow.id

      await app.route('**/api/v1/authz/can_i', async (route) => {
        const body = route.request().postDataJSON() as {
          resource_type?: string
          resource_labels?: { kind?: string }
          resource_project?: string
        }
        if (
          body.resource_type === 'step_type' &&
          body.resource_labels?.kind === 'wait' &&
          body.resource_project === deniedProject.id
        ) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              allowed: false,
              denied: true,
              denied_by: 'no-waits',
              denial_reason: 'policy_deny',
              denied_scope: 'project',
              denied_project: 'payments',
            }),
          })
          return
        }
        await route.continue()
      })

      await app.goto(toAppUrl('/workflows'))
      const projectSelector = app.getByRole('combobox', { name: 'Project' })
      await projectSelector.click()
      await app.getByRole('option', { name: 'All projects' }).click()

      await app.getByPlaceholder('Filter by name').fill(deniedWorkflowName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      const deniedRow = app.getByRole('row').filter({ hasText: deniedWorkflowName })
      await expect(deniedRow).toBeVisible()
      const deniedMenuToggle = deniedRow.getByRole('button', { name: `Actions for ${deniedWorkflowName}` })
      await deniedMenuToggle.focus()
      await deniedMenuToggle.press('Enter')
      const deniedEditAction = app.getByRole('menuitem', { name: 'Edit workflow' })
      await expect(deniedEditAction).toHaveAttribute('aria-disabled', 'true')
      await app.keyboard.press('ArrowDown')
      await expect(deniedEditAction).toBeFocused()
      await deniedEditAction.hover()
      await expect(app.getByRole('tooltip')).toHaveText(STEP_TYPE_DENIAL_MESSAGE)
      await app.keyboard.press('Enter')
      await expect(app).toHaveURL(/\/workflows/)

      await app.keyboard.press('Escape')
      await app.getByPlaceholder('Filter by name').fill(allowedWorkflowName)
      await app.getByRole('button', { name: 'Apply filter' }).click()
      const allowedRow = app.getByRole('row').filter({ hasText: allowedWorkflowName })
      await expect(allowedRow).toBeVisible()
      await allowedRow.getByRole('button', { name: `Actions for ${allowedWorkflowName}` }).click()
      await expect(app.getByRole('menuitem', { name: 'Edit workflow' })).not.toHaveAttribute('aria-disabled', 'true')
    } finally {
      if (deniedWorkflowId) await deleteWorkflowViaApi(app, deniedWorkflowId)
      if (allowedWorkflowId) await deleteWorkflowViaApi(app, allowedWorkflowId)
      if (deniedProjectId) await deleteProjectViaApi(app, deniedProjectId)
      if (allowedProjectId) await deleteProjectViaApi(app, allowedProjectId)
    }
  })
})
