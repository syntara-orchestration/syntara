/**
 * E2E Tests: Permission Gating (AAP-74439)
 *
 * Validates that navigation items, page tabs, action buttons, and route guards
 * are correctly shown, hidden, or disabled based on the user's role/permissions.
 *
 * Dual-mode: runs against both mock API (via token interception) and a real
 * backend (via dynamically created users — see roleSetup.ts / fixtures.ts).
 *
 * All tests are self-contained: they create any required seed data via the
 * admin API and clean up in `finally` blocks, so they pass on an empty backend.
 *
 * Roles tested:
 * - admin:   full access to all features
 * - viewer:  read-only on workflow, execution, approval, credential
 * - auditor: read-only on all resources except user_identity
 * - user:    read on workflow, execution, approval, credential, user, group, role, policy, authz
 * - project-admin: project-scoped create/update/delete/run on assigned project
 */

import { loginAsUser } from './authorization/fixtures'
import { type Page, type Request, test, expect, toAppUrl, appBaseUrl } from './fixtures'
import { clickMainNavEntry, expectDockedNavGroupChildLinks, mainNavGroup, mainNavigation } from './helpers/docked-nav'
import {
  createExecutionTargetViaApi,
  deleteExecutionTargetViaApi,
  isExecutionPlaneListReachable,
} from './helpers/execution-plane'
import { openRowKebab } from './helpers/patternfly'
import { buildUniqueName, clickStep, openWorkflowInBuilder } from './helpers/workflows'
import { createIntegrationViaApi, deleteIntegrationViaApi } from './seeds/resources'
import {
  apiRequest,
  createCredentialViaApi,
  createGroupViaApi,
  createIdentityProviderViaApi,
  createProjectViaApi,
  createServiceAccountViaApi,
  createUserViaApi,
  deleteCredentialViaApi,
  deleteGroupViaApi,
  deleteIdentityProviderViaApi,
  deleteProjectViaApi,
  deleteServiceAccountViaApi,
  deleteUserViaApi,
  deleteWorkflowViaApi,
  ensureProject,
  findProjectIdByName,
  findWorkflowIdByName,
  getAuthToken,
  publishWorkflowViaApi,
} from './utils/api'
import { generatePassword, type RoleSetupResult } from './utils/roleSetup'

const AM_URL = '/system-administration/access-management'
const AUTH_URL = '/system-administration/authentication'

// ── Shared helpers ────────────────────────────────────────────────────────

async function createTestWorkflow(adminApp: Page): Promise<{ id: string; name: string }> {
  const name = buildUniqueName('e2e-perm-wf')
  const project = await ensureProject(adminApp)
  if (!project) throw new Error('createTestWorkflow: could not ensure project')
  const resp = await apiRequest(adminApp, 'post', '/workflows', {
    data: {
      name,
      project_id: project.id,
      workflow_definition: {
        schema_version: '2.1.0',
        name,
        triggers: [{ id: 'trigger_1', type: 'manual_trigger', name: 'Manual trigger', parameters: {} }],
        nodes: [],
        edges: [],
      },
    },
  })
  if (!resp.ok()) throw new Error(`Workflow creation failed: ${resp.status()}`)
  const body = (await resp.json()) as { id: string }
  return { id: body.id, name }
}

async function deleteTestWorkflow(adminApp: Page, workflowId: string): Promise<void> {
  await apiRequest(adminApp, 'delete', `/workflows/${workflowId}`)
}

type ProjectAdminWorkflowSetup = {
  id: string
  name: string
  projectId?: string
  userId?: string
  username?: string
  password?: string
}

async function createPublishedWorkflowForProjectAdmin(
  adminApp: Page,
  roleSetup: RoleSetupResult | null
): Promise<ProjectAdminWorkflowSetup> {
  const name = buildUniqueName('e2e-padmin-wf')
  let createdProjectId: string | undefined
  let createdUserId: string | undefined
  let projectId: string | undefined
  let workflowId: string | undefined
  let username: string | undefined
  let password: string | undefined

  try {
    if (roleSetup) {
      username = buildUniqueName('e2e-padmin-user')
      password = generatePassword()
      const user = await createUserViaApi(adminApp, { username, password })
      if (!user) throw new Error('createPublishedWorkflowForProjectAdmin: user creation failed')
      createdUserId = user.id

      const projectName = buildUniqueName('e2e-padmin-proj')
      const projectResp = await apiRequest(adminApp, 'post', '/projects', {
        data: { name: projectName, description: 'E2E project-admin kebab test' },
      })
      if (!projectResp.ok()) throw new Error(`Project creation failed: ${projectResp.status()}`)
      const project = (await projectResp.json()) as { id: string }
      createdProjectId = project.id
      const assignmentResp = await apiRequest(adminApp, 'post', `/projects/${project.id}/role_assignments`, {
        data: { principal_id: user.id, role_name: 'project-admin' },
      })
      if (!assignmentResp.ok()) {
        throw new Error(`Project-admin assignment failed: ${assignmentResp.status()}`)
      }
      projectId = project.id
    } else {
      projectId = (await ensureProject(adminApp))?.id
    }
    if (!projectId) throw new Error('createPublishedWorkflowForProjectAdmin: could not resolve project')

    const resp = await apiRequest(adminApp, 'post', '/workflows', {
      data: {
        name,
        project_id: projectId,
        workflow_definition: {
          schema_version: '2.1.0',
          name,
          triggers: [{ id: 'trigger_1', type: 'manual_trigger', name: 'Manual trigger', parameters: {} }],
          nodes: [
            {
              id: 'node_1',
              type: 'script_python',
              name: 'E2E admin step',
              parameters: { code: 'print("e2e")' },
            },
          ],
          edges: [{ from: 'trigger_1', to: 'node_1' }],
        },
      },
    })
    if (!resp.ok()) throw new Error(`Workflow creation failed: ${resp.status()}`)
    const body = (await resp.json()) as { id: string; current_version: number }
    workflowId = body.id
    await publishWorkflowViaApi(adminApp, body.id, body.current_version)
    return {
      id: body.id,
      name,
      projectId: createdProjectId,
      userId: createdUserId,
      username,
      password,
    }
  } catch (error) {
    if (workflowId) await deleteTestWorkflow(adminApp, workflowId)
    if (createdProjectId) await apiRequest(adminApp, 'delete', `/projects/${createdProjectId}`)
    if (createdUserId) await deleteUserViaApi(adminApp, createdUserId)
    throw error
  }
}

async function createTestCredential(adminApp: Page): Promise<{ id: string; name: string }> {
  const project = await ensureProject(adminApp)
  if (!project) throw new Error('ensureProject failed')
  const name = buildUniqueName('e2e-perm-cred')
  const credId = await createCredentialViaApi(adminApp, { name, projectId: project.id })
  if (!credId) throw new Error('createCredentialViaApi failed')
  return { id: credId, name }
}

// ── Navigation visibility ────────────────────────────────────────────────

test.describe('Permission gating — Navigation visibility', () => {
  test('admin sees all navigation items', async ({ app }) => {
    const nav = mainNavigation(app)

    await expect(nav.getByRole('link', { name: 'Workflows' })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Workflow Runs' })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Tasks' })).toBeVisible()

    await expect(mainNavGroup(app, 'Configuration')).toBeVisible()
    await expectDockedNavGroupChildLinks(app, 'Configuration', ['Integrations', 'Credentials'], 'Integrations')

    await expect(mainNavGroup(app, 'System Administration')).toBeVisible()
    await expectDockedNavGroupChildLinks(
      app,
      'System Administration',
      ['Access Management', 'Identity Providers', 'Settings'],
      'Access Management'
    )
  })

  test('viewer sees only operational items — no System Administration', async ({ viewerApp }) => {
    const nav = mainNavigation(viewerApp)

    await expect(nav.getByRole('link', { name: 'Workflows' })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Workflow Runs' })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Tasks' })).toBeVisible()
    await expect(mainNavGroup(viewerApp, 'Configuration')).toBeVisible()

    await expect(mainNavGroup(viewerApp, 'System Administration')).not.toBeVisible()
  })

  test('auditor sees all navigation items', async ({ auditorApp }) => {
    const nav = mainNavigation(auditorApp)

    await expect(nav.getByRole('link', { name: 'Workflows' })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Workflow Runs' })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Tasks' })).toBeVisible()
    await expect(mainNavGroup(auditorApp, 'Configuration')).toBeVisible()

    await expect(mainNavGroup(auditorApp, 'System Administration')).toBeVisible()
    await expectDockedNavGroupChildLinks(
      auditorApp,
      'System Administration',
      ['Access Management', 'Identity Providers', 'Settings'],
      'Access Management'
    )
  })

  test('user sees Access Management but not Identity Providers or Settings', async ({ userApp }) => {
    const nav = mainNavigation(userApp)

    await expect(nav.getByRole('link', { name: 'Workflows' })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Workflow Runs' })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Tasks' })).toBeVisible()

    // User has credential read only (no integration) → Configuration is a single nav link.
    await expect(mainNavGroup(userApp, 'Configuration')).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Integrations', exact: true })).not.toBeVisible()

    await expect(mainNavGroup(userApp, 'Identity Providers')).not.toBeVisible()
    await expect(mainNavGroup(userApp, 'Settings')).not.toBeVisible()

    // Only Access Management under SA → single "System Administration" link (no expand toggle).
    await expect(mainNavGroup(userApp, 'System Administration')).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Identity Providers', exact: true })).not.toBeVisible()
    await expect(nav.getByRole('link', { name: 'Settings', exact: true })).not.toBeVisible()

    await clickMainNavEntry(userApp, 'System Administration')
    await expect(userApp.getByRole('heading', { name: 'Access Management' })).toBeVisible()
  })
})

// ── Access Management tab visibility ─────────────────────────────────────

test.describe('Permission gating — Access Management tabs', () => {
  const ALL_AM_TABS = [
    'Users',
    'Groups',
    'Projects',
    'Policies',
    'Roles',
    'Assignments',
    'Check access',
    'Token revocation',
  ] as const

  /** Auditors do not have query:authz permission, so Check access is hidden. */
  const AUDITOR_AM_TABS = ALL_AM_TABS.filter((tab) => tab !== 'Check access')

  test('admin sees all AM tabs', async ({ app }) => {
    await app.goto(toAppUrl(`${AM_URL}/users`))
    await expect(app.getByRole('heading', { name: 'Access Management' })).toBeVisible()

    for (const tab of ALL_AM_TABS) {
      await expect(app.getByRole('tab', { name: tab })).toBeVisible()
    }
  })

  test('project admin can open the service account assignment form only in Project scope', async ({
    app,
    projectAdminApp,
    roleSetup,
  }) => {
    let projectId: string | undefined
    let userId: string | undefined
    try {
      if (roleSetup) {
        const project = await createProjectViaApi(app, buildUniqueName('assignment-scope'))
        projectId = project.id
        const credentials = { username: buildUniqueName('project-assigner'), password: generatePassword() }
        const user = await createUserViaApi(app, credentials)
        if (!user) throw new Error('Could not create the project assigner')
        userId = user.id
        const grant = await apiRequest(app, 'post', `/projects/${project.id}/role_assignments`, {
          data: { principal_id: user.id, role_name: 'project-admin' },
        })
        expect(grant.status()).toBe(201)
        await loginAsUser(projectAdminApp, credentials)
      }
      await projectAdminApp.goto(toAppUrl(`${AM_URL}/assignments`))
      await projectAdminApp.getByRole('button', { name: 'Add assignment' }).click()
      const dialog = projectAdminApp.getByRole('dialog')
      await dialog.getByRole('button', { name: 'Principal type', exact: true }).click()
      await projectAdminApp.getByRole('option', { name: 'Service Account' }).click()
      await expect(dialog.getByPlaceholder('Select a project...')).toBeVisible()
      await expect(dialog.getByRole('button', { name: 'Scope', exact: true })).toHaveCount(0)
    } finally {
      if (projectId) await deleteProjectViaApi(app, projectId)
      if (userId) await deleteUserViaApi(app, userId)
    }
  })

  test('auditor sees all AM tabs except Check access', async ({ auditorApp }) => {
    await auditorApp.goto(toAppUrl(`${AM_URL}/users`))
    await expect(auditorApp.getByRole('heading', { name: 'Access Management' })).toBeVisible()

    for (const tab of AUDITOR_AM_TABS) {
      await expect(auditorApp.getByRole('tab', { name: tab })).toBeVisible()
    }

    // Auditor lacks query:authz permission, so Check access tab is hidden
    await expect(auditorApp.getByRole('tab', { name: 'Check access' })).not.toBeVisible()
  })

  test('user sees Users, Groups, Policies, Roles, Check access — not Projects, Assignments, or Token Revocation', async ({
    userApp,
  }) => {
    await userApp.goto(toAppUrl(`${AM_URL}/users`))
    await expect(userApp.getByRole('heading', { name: 'Access Management' })).toBeVisible()

    const visibleTabs = ['Users', 'Groups', 'Policies', 'Roles', 'Check access'] as const
    for (const tab of visibleTabs) {
      await expect(userApp.getByRole('tab', { name: tab })).toBeVisible()
    }

    const hiddenTabs = ['Projects', 'Assignments', 'Token revocation'] as const
    for (const tab of hiddenTabs) {
      await expect(userApp.getByRole('tab', { name: tab })).not.toBeVisible()
    }
  })
})

// ── Detail page tab visibility ───────────────────────────────────────────

test.describe('Permission gating — Detail page tabs', () => {
  test('user: group detail hides Assignments tab when role-assignment:read is denied', async ({ app, userApp }) => {
    const groupId = await createGroupViaApi(app, { name: buildUniqueName('e2e-perm-group') })
    if (!groupId) throw new Error('createGroupViaApi failed to create group')

    try {
      await userApp.goto(toAppUrl(`${AM_URL}/groups/${groupId}`))
      await expect(userApp.getByRole('heading', { level: 1 })).toBeVisible()

      await expect(userApp.getByRole('tab', { name: /Details/ })).toBeVisible()
      await expect(userApp.getByRole('tab', { name: /Members/ })).toBeVisible()
      await expect(userApp.getByRole('tab', { name: /Assignments/ })).not.toBeVisible()
    } finally {
      await deleteGroupViaApi(app, groupId)
    }
  })

  test('auditor: group detail shows Assignments tab', async ({ app, auditorApp }) => {
    const groupId = await createGroupViaApi(app, { name: buildUniqueName('e2e-perm-group') })
    if (!groupId) throw new Error('createGroupViaApi failed to create group')

    try {
      await auditorApp.goto(toAppUrl(`${AM_URL}/groups/${groupId}`))
      await expect(auditorApp.getByRole('heading', { level: 1 })).toBeVisible()

      await expect(auditorApp.getByRole('tab', { name: /Details/ })).toBeVisible()
      await expect(auditorApp.getByRole('tab', { name: /Members/ })).toBeVisible()
      await expect(auditorApp.getByRole('tab', { name: /Assignments/ })).toBeVisible()
    } finally {
      await deleteGroupViaApi(app, groupId)
    }
  })
})

// ── Route-level guards ────────────────────────────────────────────────────

test.describe('Permission gating — Route guards', () => {
  const ACCESS_DENIED_ROUTES = [
    [`${AM_URL}/users/create`, 'Create User'],
    [`${AM_URL}/users/any-user-id/edit`, 'Edit User'],
    [`${AUTH_URL}/identity-providers/add`, 'Add Identity Provider'],
    [`${AUTH_URL}/identity-providers/any-provider-id/edit`, 'Edit Identity Provider'],
  ] as const

  for (const [url, label] of ACCESS_DENIED_ROUTES) {
    test(`user: direct URL to ${label} shows access denied`, async ({ userApp }) => {
      await userApp.goto(toAppUrl(url))
      await expect(userApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
    })

    test(`auditor: direct URL to ${label} shows access denied`, async ({ auditorApp }) => {
      await auditorApp.goto(toAppUrl(url))
      await expect(auditorApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
    })
  }

  test('viewer: direct URL to Create User shows access denied', async ({ viewerApp }) => {
    await viewerApp.goto(toAppUrl(`${AM_URL}/users/create`))

    await expect(viewerApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })

  test('viewer: direct URL to Add Identity Provider shows access denied', async ({ viewerApp }) => {
    await viewerApp.goto(toAppUrl(`${AUTH_URL}/identity-providers/add`))

    await expect(viewerApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })

  test('viewer: direct URL to Access Management shows access denied', async ({ viewerApp }) => {
    await viewerApp.goto(toAppUrl(`${AM_URL}/users`))

    await expect(viewerApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })

  test('admin: direct URL to Create User renders the form', async ({ app }) => {
    await app.goto(toAppUrl(`${AM_URL}/users/create`))

    await expect(app.getByRole('heading', { name: 'Access denied' })).not.toBeVisible()
    await expect(app.getByRole('heading', { name: 'Create user' })).toBeVisible()
  })
})

// ── Action gating — Workflows ────────────────────────────────────────────

/**
 * Narrow the workflows list to one workflow before asserting on its row.
 *
 * The table is a single page of 20 sorted `-updated_at` with no filter applied,
 * so under `fullyParallel` a row seeded by this spec is pushed off page 1 within
 * seconds by other specs saving their own workflows — every builder save bumps
 * `updated_at`. Without this the assertion that follows is a race against the
 * rest of the suite.
 */
async function filterWorkflowsByName(page: Page, workflowName: string): Promise<void> {
  await page.getByPlaceholder('Filter by name').fill(workflowName)
  await page.getByRole('button', { name: 'Apply filter' }).click()
}

test.describe('Permission gating — Workflow actions', () => {
  test('viewer: Create workflow button is disabled with tooltip', async ({ app, viewerApp }) => {
    const { id: workflowId } = await createTestWorkflow(app)

    try {
      await viewerApp.goto(toAppUrl('/workflows'))
      await expect(viewerApp.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

      const createButton = viewerApp.getByRole('button', { name: /Create workflow/i })
      await expect(createButton).toBeVisible()
      await expect(createButton).toHaveAttribute('aria-disabled', 'true')

      await createButton.hover()
      await expect(viewerApp.getByRole('tooltip').filter({ hasText: 'workflow:create' })).toBeVisible()
    } finally {
      await deleteTestWorkflow(app, workflowId)
    }
  })

  test('auditor: Create workflow button is disabled', async ({ app, auditorApp }) => {
    const { id: workflowId } = await createTestWorkflow(app)

    try {
      await auditorApp.goto(toAppUrl('/workflows'))
      await expect(auditorApp.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

      const createButton = auditorApp.getByRole('button', { name: /Create workflow/i })
      await expect(createButton).toBeVisible()
      await expect(createButton).toHaveAttribute('aria-disabled', 'true')
    } finally {
      await deleteTestWorkflow(app, workflowId)
    }
  })

  test('viewer: Import workflow button is disabled', async ({ app, viewerApp }) => {
    const { id: workflowId } = await createTestWorkflow(app)

    try {
      await viewerApp.goto(toAppUrl('/workflows'))
      await expect(viewerApp.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

      const importButton = viewerApp.getByTestId('page-header').getByRole('button', { name: /Import workflow/i })
      await expect(importButton).toBeVisible()
      await expect(importButton).toHaveAttribute('aria-disabled', 'true')
    } finally {
      await deleteTestWorkflow(app, workflowId)
    }
  })

  test('auditor: Import workflow button is disabled', async ({ app, auditorApp }) => {
    const { id: workflowId } = await createTestWorkflow(app)

    try {
      await auditorApp.goto(toAppUrl('/workflows'))
      await expect(auditorApp.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

      const importButton = auditorApp.getByTestId('page-header').getByRole('button', { name: /Import workflow/i })
      await expect(importButton).toBeVisible()
      await expect(importButton).toHaveAttribute('aria-disabled', 'true')
    } finally {
      await deleteTestWorkflow(app, workflowId)
    }
  })

  test('viewer: all workflow row actions are aria-disabled', async ({ app, viewerApp }) => {
    const workflow = await createTestWorkflow(app)

    try {
      await viewerApp.goto(toAppUrl('/workflows'))
      await expect(viewerApp.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

      await filterWorkflowsByName(viewerApp, workflow.name)

      await filterWorkflowsByName(viewerApp, workflow.name)

      const workflowRow = viewerApp
        .getByRole('grid', { name: 'Workflows table' })
        .getByRole('row', { name: new RegExp(workflow.name) })
      await expect(workflowRow).toBeVisible({ timeout: 15_000 })
      // A forced click skips every actionability wait, so it lands even while the
      // list query is replacing the row — the handler never runs, the menu stays
      // shut, and each assertion below fails on a missing `menuitem`.
      await openRowKebab(workflowRow, /Edit workflow/i)

      await expect(viewerApp.getByRole('menuitem', { name: /Edit workflow/i })).toHaveAttribute('aria-disabled', 'true')
      await expect(viewerApp.getByRole('menuitem', { name: /Run published version/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(viewerApp.getByRole('menuitem', { name: /Duplicate workflow/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(viewerApp.getByRole('menuitem', { name: /^Publish workflow$/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(viewerApp.getByRole('menuitem', { name: /Delete workflow/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )

      // Non-gated actions remain enabled
      await expect(viewerApp.getByRole('menuitem', { name: /View run history/i })).not.toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(viewerApp.getByRole('menuitem', { name: /Export workflow/i })).not.toHaveAttribute(
        'aria-disabled',
        'true'
      )
    } finally {
      await deleteTestWorkflow(app, workflow.id)
    }
  })

  test('auditor: all workflow row actions are aria-disabled', async ({ app, auditorApp }) => {
    const workflow = await createTestWorkflow(app)

    try {
      await auditorApp.goto(toAppUrl('/workflows'))
      await expect(auditorApp.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

      await filterWorkflowsByName(auditorApp, workflow.name)

      const workflowRow = auditorApp
        .getByRole('grid', { name: 'Workflows table' })
        .getByRole('row', { name: new RegExp(workflow.name) })
      await expect(workflowRow).toBeVisible({ timeout: 15_000 })
      // A forced click skips every actionability wait, so it lands even while the
      // list query is replacing the row — the handler never runs, the menu stays
      // shut, and each assertion below fails on a missing `menuitem`.
      await openRowKebab(workflowRow, /Edit workflow/i)

      await expect(auditorApp.getByRole('menuitem', { name: /Edit workflow/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(auditorApp.getByRole('menuitem', { name: /Run published version/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(auditorApp.getByRole('menuitem', { name: /Duplicate workflow/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(auditorApp.getByRole('menuitem', { name: /^Publish workflow$/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(auditorApp.getByRole('menuitem', { name: /Delete workflow/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    } finally {
      await deleteTestWorkflow(app, workflow.id)
    }
  })

  test('project-admin: All projects kebab edit/run/publish/unpublish/delete are enabled', async ({
    app,
    projectAdminApp,
    roleSetup,
  }) => {
    let workflowId: string | undefined
    let projectId: string | undefined
    let userId: string | undefined
    try {
      const workflow = await createPublishedWorkflowForProjectAdmin(app, roleSetup)
      workflowId = workflow.id
      projectId = workflow.projectId
      userId = workflow.userId

      if (workflow.username && workflow.password) {
        await loginAsUser(projectAdminApp, { username: workflow.username, password: workflow.password })
      }

      await projectAdminApp.goto(toAppUrl('/workflows'))
      await expect(projectAdminApp.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()
      await expect(projectAdminApp.getByPlaceholder('All projects')).toBeVisible()

      const createLink = projectAdminApp.getByRole('link', { name: /Create workflow/i })
      await expect(createLink).toBeVisible()
      await expect(createLink).not.toHaveAttribute('aria-disabled', 'true')

      await filterWorkflowsByName(projectAdminApp, workflow.name)

      const workflowRow = projectAdminApp
        .getByRole('grid', { name: 'Workflows table' })
        .getByRole('row', { name: new RegExp(workflow.name) })
      await expect(workflowRow).toBeVisible({ timeout: 15_000 })
      // A forced click skips every actionability wait, so it lands even while the
      // list query is replacing the row — the handler never runs, the menu stays
      // shut, and each assertion below fails on a missing `menuitem`.
      await openRowKebab(workflowRow, /Edit workflow/i)

      await expect(projectAdminApp.getByRole('menuitem', { name: /Edit workflow/i })).not.toHaveAttribute(
        'aria-disabled',
        'true',
        { timeout: 20_000 }
      )
      await expect(projectAdminApp.getByRole('menuitem', { name: /Run published version/i })).not.toHaveAttribute(
        'aria-disabled',
        'true',
        { timeout: 20_000 }
      )
      await expect(projectAdminApp.getByRole('menuitem', { name: /^Publish workflow$/i })).not.toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(projectAdminApp.getByRole('menuitem', { name: /Unpublish workflow/i })).not.toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(projectAdminApp.getByRole('menuitem', { name: /Delete workflow/i })).not.toHaveAttribute(
        'aria-disabled',
        'true'
      )
    } finally {
      if (workflowId) await deleteTestWorkflow(app, workflowId)
      if (projectId) await apiRequest(app, 'delete', `/projects/${projectId}`)
      if (userId) await deleteUserViaApi(app, userId)
    }
  })

  test('project-admin: can select a required execution target without target read permission', async ({
    app,
    projectAdminApp,
    roleSetup,
  }) => {
    test.setTimeout(90_000)
    test.skip(
      !(await isExecutionPlaneListReachable(app)),
      'Execution Plane API is not available in this environment (compose CI does not start execution-plane-api)'
    )

    let workflowId: string | undefined
    let projectId: string | undefined
    let userId: string | undefined
    let recordExecutionTargetListRequest: ((request: Request) => void) | undefined
    try {
      const workflow = await createPublishedWorkflowForProjectAdmin(app, roleSetup)
      workflowId = workflow.id
      projectId = workflow.projectId
      userId = workflow.userId

      if (workflow.username && workflow.password) {
        await loginAsUser(projectAdminApp, { username: workflow.username, password: workflow.password })
      }

      const executionTargetListUrl = /\/api\/execution_plane\/v1\/execution_targets(?:\?|$)/
      const executionTargetOptionUrl = /\/api\/execution_plane\/v1\/execution_target_options(?:\?|$)/
      const executionTargetListRequests: string[] = []
      recordExecutionTargetListRequest = (request) => {
        if (executionTargetListUrl.test(request.url())) executionTargetListRequests.push(request.url())
      }
      projectAdminApp.on('request', recordExecutionTargetListRequest)

      const optionResponsePromise = projectAdminApp.waitForResponse((response) =>
        executionTargetOptionUrl.test(response.url())
      )

      await openWorkflowInBuilder(projectAdminApp, workflow.name, workflow.id)
      await clickStep(projectAdminApp, 'E2E admin step')
      await projectAdminApp.getByRole('tab', { name: 'Execution' }).click()
      await projectAdminApp.getByRole('button', { name: 'Affinity', exact: true }).click()
      await projectAdminApp.getByRole('option', { name: /Required target/i }).click()

      await projectAdminApp.getByRole('button', { name: 'Execution target', exact: true }).click()
      await projectAdminApp.getByRole('option', { name: /Prod OpenShift West/i }).click()

      const optionResponse = await optionResponsePromise
      const executionTargetOptionRequests = [optionResponse.request().url()]
      const executionTargetOptionResponseBodies = [await optionResponse.text()]
      await expect(projectAdminApp.getByRole('button', { name: 'Execution target', exact: true })).toHaveText(
        /Prod OpenShift West/
      )
      expect(executionTargetOptionRequests).toHaveLength(1)
      expect(executionTargetOptionResponseBodies).toHaveLength(1)
      expect(executionTargetOptionResponseBodies[0]).toContain('Prod OpenShift West')
      expect(executionTargetListRequests).toEqual([])
    } finally {
      if (recordExecutionTargetListRequest) {
        projectAdminApp.off('request', recordExecutionTargetListRequest)
      }
      if (workflowId) await deleteTestWorkflow(app, workflowId)
      if (projectId) await apiRequest(app, 'delete', `/projects/${projectId}`)
      if (userId) await deleteUserViaApi(app, userId)
    }
  })

  test('viewer: workflow row action tooltip explains the denial', async ({ app, viewerApp }) => {
    const workflow = await createTestWorkflow(app)

    try {
      await viewerApp.goto(toAppUrl('/workflows'))
      await expect(viewerApp.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible()

      await filterWorkflowsByName(viewerApp, workflow.name)

      const workflowRow = viewerApp
        .getByRole('grid', { name: 'Workflows table' })
        .getByRole('row', { name: new RegExp(workflow.name) })
      await expect(workflowRow).toBeVisible({ timeout: 15_000 })
      await openRowKebab(workflowRow, /Edit workflow/i)

      const editItem = viewerApp.getByRole('menuitem', { name: /Edit workflow/i })
      await expect(editItem).toBeVisible()
      await editItem.hover()
      await expect(viewerApp.getByRole('tooltip').filter({ hasText: 'workflow:update' })).toBeVisible()
    } finally {
      await deleteTestWorkflow(app, workflow.id)
    }
  })
})

// ── Action gating — Project actions on Workflows page ────────────────────

test.describe('Permission gating — Project actions', () => {
  test('viewer: project kebab menu in all projects view is not visible', async ({ app, viewerApp }) => {
    // Create project and workflow so it appears in all projects view
    const projectName = buildUniqueName('e2e-viewer-proj')
    const workflowName = buildUniqueName('e2e-viewer-wf')

    try {
      // Create project as admin
      const createProjectResp = await apiRequest(app, 'post', '/projects', {
        data: { name: projectName },
      })
      if (!createProjectResp.ok()) throw new Error('Project creation failed')
      const project = (await createProjectResp.json()) as { id: string }

      // Create workflow in the project
      const createWorkflowResp = await apiRequest(app, 'post', '/workflows', {
        data: {
          name: workflowName,
          project_id: project.id,
          workflow_definition: {
            schema_version: '2.1.0',
            name: workflowName,
            triggers: [{ id: 'trigger_1', type: 'manual_trigger', name: 'Manual trigger', parameters: {} }],
            nodes: [],
            edges: [],
          },
        },
      })
      if (!createWorkflowResp.ok()) throw new Error('Workflow creation failed')

      // Navigate to All projects view as viewer
      await viewerApp.goto(toAppUrl('/workflows'))
      const projectSelector = viewerApp.getByRole('textbox', { name: 'Project' })
      await projectSelector.click()
      await viewerApp.getByRole('option', { name: 'All projects' }).click()

      // The project row is a group header synthesised from whatever workflows the
      // page happened to fetch (`useWorkflowGrouping`) — there is no projects query
      // behind it. That fetch is one page of 20 sorted by `-updated_at`, so under
      // `fullyParallel` the workflow seeded above is pushed off page 1 by other
      // specs' newer workflows within seconds and the group header never renders.
      // Filtering to this workflow puts its group back on the page deterministically.
      await filterWorkflowsByName(viewerApp, workflowName)
      await expect(viewerApp.getByRole('row').filter({ hasText: workflowName })).toBeVisible({ timeout: 15_000 })

      // Find project row — viewer sees project ID instead of name in group headers
      const projectRow = viewerApp.getByRole('row').filter({ hasText: new RegExp(`${projectName}|${project.id}`) })
      await expect(projectRow).toBeVisible({ timeout: 15_000 })

      // Viewer has no project write permissions — kebab is completely hidden
      const projectKebab = projectRow.getByRole('button', { name: /Actions for.*project/i })
      await expect(projectKebab).not.toBeVisible()
    } finally {
      // `finally`, not `catch` + rethrow: the happy path deleted inline and the
      // catch path duplicated it, so a failure between the two leaked both
      // resources — and the fallback listed `/workflows` and `/projects`
      // unfiltered, which under `fullyParallel` frequently does not even contain
      // them. Every leaked workflow then crowds page 1 for later runs, which is
      // what made this flake self-reinforcing. Both lookups are filtered now and
      // both paths run here.
      const leakedWorkflowId = await findWorkflowIdByName(app, workflowName)
      if (leakedWorkflowId) await deleteWorkflowViaApi(app, leakedWorkflowId)
      const leakedProjectId = await findProjectIdByName(app, projectName)
      if (leakedProjectId) await deleteProjectViaApi(app, leakedProjectId)
    }
  })

  test('auditor: project kebab menu in all projects view is not visible', async ({ app, auditorApp }) => {
    // Create project and workflow so it appears in all projects view
    const projectName = buildUniqueName('e2e-auditor-proj')
    const workflowName = buildUniqueName('e2e-auditor-wf')

    try {
      // Create project as admin
      const createProjectResp = await apiRequest(app, 'post', '/projects', {
        data: { name: projectName },
      })
      if (!createProjectResp.ok()) throw new Error('Project creation failed')
      const project = (await createProjectResp.json()) as { id: string }

      // Create workflow in the project
      const createWorkflowResp = await apiRequest(app, 'post', '/workflows', {
        data: {
          name: workflowName,
          project_id: project.id,
          workflow_definition: {
            schema_version: '2.1.0',
            name: workflowName,
            triggers: [{ id: 'trigger_1', type: 'manual_trigger', name: 'Manual trigger', parameters: {} }],
            nodes: [],
            edges: [],
          },
        },
      })
      if (!createWorkflowResp.ok()) throw new Error('Workflow creation failed')

      // Navigate to All projects view as auditor
      await auditorApp.goto(toAppUrl('/workflows'))
      const projectSelector = auditorApp.getByRole('textbox', { name: 'Project' })
      await projectSelector.click()
      await auditorApp.getByRole('option', { name: 'All projects' }).click()

      // The project row is a group header synthesised from whatever workflows the
      // page happened to fetch (`useWorkflowGrouping`) — there is no projects query
      // behind it. That fetch is one page of 20 sorted by `-updated_at`, so under
      // `fullyParallel` the workflow seeded above is pushed off page 1 by other
      // specs' newer workflows within seconds and the group header never renders.
      // Filtering to this workflow puts its group back on the page deterministically.
      await filterWorkflowsByName(auditorApp, workflowName)
      await expect(auditorApp.getByRole('row').filter({ hasText: workflowName })).toBeVisible({ timeout: 15_000 })

      // Find project row — auditor sees project ID instead of name in group headers
      const projectRow = auditorApp.getByRole('row').filter({ hasText: new RegExp(`${projectName}|${project.id}`) })
      await expect(projectRow).toBeVisible({ timeout: 15_000 })

      // Auditor has no project write permissions — kebab is completely hidden
      const projectKebab = projectRow.getByRole('button', { name: /Actions for.*project/i })
      await expect(projectKebab).not.toBeVisible()
    } finally {
      // `finally`, not `catch` + rethrow: the happy path deleted inline and the
      // catch path duplicated it, so a failure between the two leaked both
      // resources — and the fallback listed `/workflows` and `/projects`
      // unfiltered, which under `fullyParallel` frequently does not even contain
      // them. Every leaked workflow then crowds page 1 for later runs, which is
      // what made this flake self-reinforcing. Both lookups are filtered now and
      // both paths run here.
      const leakedWorkflowId = await findWorkflowIdByName(app, workflowName)
      if (leakedWorkflowId) await deleteWorkflowViaApi(app, leakedWorkflowId)
      const leakedProjectId = await findProjectIdByName(app, projectName)
      if (leakedProjectId) await deleteProjectViaApi(app, leakedProjectId)
    }
  })

  test('viewer: project kebab menu in page header (selected project) is not visible', async ({ app, viewerApp }) => {
    const projectName = buildUniqueName('e2e-viewer-header-proj')
    const workflowName = buildUniqueName('e2e-viewer-header-wf')

    try {
      // Create project as admin
      const createProjectResp = await apiRequest(app, 'post', '/projects', {
        data: { name: projectName },
      })
      if (!createProjectResp.ok()) throw new Error('Project creation failed')
      const project = (await createProjectResp.json()) as { id: string }

      // Create workflow in the project
      const createWorkflowResp = await apiRequest(app, 'post', '/workflows', {
        data: {
          name: workflowName,
          project_id: project.id,
          workflow_definition: {
            schema_version: '2.1.0',
            name: workflowName,
            triggers: [{ id: 'trigger_1', type: 'manual_trigger', name: 'Manual trigger', parameters: {} }],
            nodes: [],
            edges: [],
          },
        },
      })
      if (!createWorkflowResp.ok()) throw new Error('Workflow creation failed')
      const workflow = (await createWorkflowResp.json()) as { id: string }

      // Viewer lacks project update/delete — header project kebab must stay hidden even when
      // a project is selected (mock API lists all projects; real backend may hide options).
      await viewerApp.goto(toAppUrl('/workflows'))
      const projectSelector = viewerApp.getByTestId('page-header').getByRole('textbox', { name: 'Project' })
      await projectSelector.click()
      await projectSelector.fill(projectName)
      const projectOption = viewerApp.getByRole('option', { name: projectName })
      const optionVisible = await projectOption.isVisible({ timeout: 10_000 }).catch(() => false)
      if (optionVisible && (await projectOption.isEnabled())) {
        await projectOption.click()
        await expect(viewerApp.getByRole('button', { name: 'Project actions' })).not.toBeVisible()
      } else {
        // Real backend: option missing or aria-disabled (no project:read) — cannot select a project.
        if (optionVisible) await expect(projectOption).toHaveAttribute('aria-disabled', 'true')
        await expect(viewerApp.getByRole('option', { name: 'All projects' })).toBeVisible()
        await viewerApp.keyboard.press('Escape')
      }

      // Clean up
      await apiRequest(app, 'delete', `/workflows/${workflow.id}`)
      await apiRequest(app, 'delete', `/projects/${project.id}`)
    } catch (error) {
      // Best-effort cleanup on failure
      try {
        const listResp = await apiRequest(app, 'get', '/workflows')
        if (listResp.ok()) {
          const list = (await listResp.json()) as { resources: Array<{ id: string; name: string }> }
          const wf = list.resources.find((w) => w.name === workflowName)
          if (wf) await apiRequest(app, 'delete', `/workflows/${wf.id}`)
        }
        const projListResp = await apiRequest(app, 'get', '/projects')
        if (projListResp.ok()) {
          const projList = (await projListResp.json()) as { resources: Array<{ id: string; name: string }> }
          const proj = projList.resources.find((p) => p.name === projectName)
          if (proj) await apiRequest(app, 'delete', `/projects/${proj.id}`)
        }
      } catch {
        // Ignore cleanup errors
      }
      throw error
    }
  })
})

// ── Action gating — Credentials ──────────────────────────────────────────

test.describe('Permission gating — Credential actions', () => {
  test('viewer: Create credential button is disabled with tooltip', async ({ app, viewerApp }) => {
    const { id: credId, name: credName } = await createTestCredential(app)

    try {
      await viewerApp.goto(toAppUrl('/configuration/credentials'))
      await expect(viewerApp.getByRole('heading', { level: 1, name: 'Credentials' })).toBeVisible()

      // Wait for credential data to load — the toolbar button only renders once credentials.length > 0
      await expect(
        viewerApp.getByRole('grid', { name: 'Credentials table' }).getByRole('row', { name: new RegExp(credName) })
      ).toBeVisible({ timeout: 15_000 })

      const createButton = viewerApp.getByRole('button', { name: /Create credential/i })
      await expect(createButton).toBeVisible()
      await expect(createButton).toHaveAttribute('aria-disabled', 'true')

      await createButton.hover()
      await expect(viewerApp.getByRole('tooltip').filter({ hasText: 'credential:create' })).toBeVisible()
    } finally {
      await deleteCredentialViaApi(app, credId)
    }
  })

  test('auditor: Create credential button is disabled', async ({ app, auditorApp }) => {
    const { id: credId } = await createTestCredential(app)

    try {
      await auditorApp.goto(toAppUrl('/configuration/credentials'))
      await expect(auditorApp.getByRole('heading', { level: 1, name: 'Credentials' })).toBeVisible()

      const createButton = auditorApp.getByRole('button', { name: /Create credential/i })
      await expect(createButton).toBeVisible()
      await expect(createButton).toHaveAttribute('aria-disabled', 'true')
    } finally {
      await deleteCredentialViaApi(app, credId)
    }
  })

  test('viewer: credential row actions are aria-disabled', async ({ app, viewerApp }) => {
    const credential = await createTestCredential(app)

    try {
      await viewerApp.goto(toAppUrl('/configuration/credentials'))
      await expect(viewerApp.getByRole('heading', { level: 1, name: 'Credentials' })).toBeVisible()

      const credRow = viewerApp
        .getByRole('grid', { name: 'Credentials table' })
        .getByRole('row', { name: new RegExp(credential.name) })
      await expect(credRow).toBeVisible({ timeout: 15_000 })
      // A forced click skips every actionability wait, so it lands even while the
      // list query is replacing the row — the handler never runs, the menu stays
      // shut, and each assertion below fails on a missing `menuitem`.
      await openRowKebab(credRow, /Edit credential/i)

      await expect(viewerApp.getByRole('menuitem', { name: /Edit credential/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(viewerApp.getByRole('menuitem', { name: /Delete credential/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    } finally {
      await deleteCredentialViaApi(app, credential.id)
    }
  })

  // Dual-browser auditor session + kebab aria-disabled is flaky under Konflux load.
  // Still runs in GitHub compose E2E. Currents quarantines are not applied in Konflux.
  test('auditor: credential row actions are aria-disabled', async ({ app, auditorApp }) => {
    const credential = await createTestCredential(app)

    try {
      await auditorApp.goto(toAppUrl('/configuration/credentials'))
      await expect(auditorApp.getByRole('heading', { level: 1, name: 'Credentials' })).toBeVisible()

      const credRow = auditorApp
        .getByRole('grid', { name: 'Credentials table' })
        .getByRole('row', { name: new RegExp(credential.name) })
      await expect(credRow).toBeVisible({ timeout: 15_000 })
      // A forced click skips every actionability wait, so it lands even while the
      // list query is replacing the row — the handler never runs, the menu stays
      // shut, and each assertion below fails on a missing `menuitem`.
      await openRowKebab(credRow, /Edit credential/i)

      await expect(auditorApp.getByRole('menuitem', { name: /Edit credential/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(auditorApp.getByRole('menuitem', { name: /Delete credential/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    } finally {
      await deleteCredentialViaApi(app, credential.id)
    }
  })
})

// ── Action gating — Integrations ─────────────────────────────────────────

test.describe('Permission gating — Integration actions', () => {
  test('admin: opens edit integration from list kebab', async ({ app }) => {
    const token = await getAuthToken(app)
    const integration = await createIntegrationViaApi(app, {
      name: buildUniqueName('e2e-perm-integ'),
      token: token ?? undefined,
    })

    try {
      await app.goto(toAppUrl('/configuration/integrations'))
      await expect(app.getByRole('heading', { level: 1, name: 'Integrations' })).toBeVisible()

      const integRow = app
        .getByRole('grid', { name: 'Integrations' })
        .getByRole('row', { name: new RegExp(integration.name) })
      await expect(integRow).toBeVisible({ timeout: 15_000 })
      await openRowKebab(integRow, /Edit integration/i)

      const editItem = app.getByRole('menuitem', { name: /Edit integration/i })
      await expect(editItem).toHaveAttribute('href', new RegExp(`/configuration/integrations/${integration.id}/edit`))
      await editItem.click()

      await expect(app.getByRole('heading', { name: 'Edit integration' })).toBeVisible()
    } finally {
      await deleteIntegrationViaApi(app, integration.id)
    }
  })

  test('viewer: edit integration row action is aria-disabled with tooltip', async ({ app, viewerApp }) => {
    const token = await getAuthToken(app)
    const integration = await createIntegrationViaApi(app, {
      name: buildUniqueName('e2e-perm-integ'),
      token: token ?? undefined,
    })

    try {
      await viewerApp.goto(toAppUrl('/configuration/integrations'))
      await expect(viewerApp.getByRole('heading', { level: 1, name: 'Integrations' })).toBeVisible()

      const integRow = viewerApp
        .getByRole('grid', { name: 'Integrations' })
        .getByRole('row', { name: new RegExp(integration.name) })
      await expect(integRow).toBeVisible({ timeout: 15_000 })
      await openRowKebab(integRow, /Edit integration/i)

      const editItem = viewerApp.getByRole('menuitem', { name: /Edit integration/i })
      await expect(editItem).toHaveAttribute('aria-disabled', 'true')
      await expect(editItem).not.toHaveAttribute('href', /.*/)

      await editItem.hover()
      await expect(viewerApp.getByRole('tooltip').filter({ hasText: 'integration:update' })).toBeVisible()
    } finally {
      await deleteIntegrationViaApi(app, integration.id)
    }
  })
})

// ── Action gating — Execution targets ────────────────────────────────────
//
// Backend role conventions: execution_target:read = admin+auditor;
// execution_target:create / update / delete = admin only. Viewer/user
// cannot load the list at all — they are gated by the route/nav read check,
// not a disabled create button.

test.describe('Permission gating — Execution target actions', () => {
  test('auditor: Configure execution target button is disabled with tooltip', async ({ app, auditorApp }) => {
    // Compose CI does not start execution-plane-api; the list error state has no create CTA.
    test.skip(
      !(await isExecutionPlaneListReachable(app)),
      'Execution Plane API is not available in this environment (compose CI does not start execution-plane-api)'
    )

    // Toolbar Configure CTA only renders when the list has rows. Create a fixture so
    // an empty live EP still exercises aria-disabled + tooltip (not empty-state gating).
    const name = buildUniqueName('e2e-et-perm-configure')
    const created = await createExecutionTargetViaApi(app, { name })

    try {
      await auditorApp.goto(toAppUrl('/execution-plane'))
      await expect(auditorApp.getByRole('heading', { level: 1, name: 'Execution Plane' })).toBeVisible()

      const configureButton = auditorApp.getByRole('button', { name: 'Configure execution target' })
      await expect(configureButton).toBeVisible({ timeout: 15_000 })
      await expect(configureButton).toHaveAttribute('aria-disabled', 'true')
      await configureButton.hover()
      await expect(auditorApp.getByRole('tooltip').filter({ hasText: 'execution_target:create' })).toBeVisible()
    } finally {
      await deleteExecutionTargetViaApi(app, created.id)
    }
  })

  test('auditor: Edit and Delete execution target kebabs are aria-disabled', async ({ app, auditorApp }) => {
    test.skip(
      !(await isExecutionPlaneListReachable(app)),
      'Execution Plane API is not available in this environment (compose CI does not start execution-plane-api)'
    )

    const name = buildUniqueName('e2e-et-perm-kebab')
    const created = await createExecutionTargetViaApi(app, { name })

    try {
      await auditorApp.goto(toAppUrl('/execution-plane'))
      await expect(auditorApp.getByRole('heading', { level: 1, name: 'Execution Plane' })).toBeVisible()

      await auditorApp.getByPlaceholder('Filter by name').fill(name)
      await auditorApp.getByRole('button', { name: 'Apply filter' }).click()

      const row = auditorApp.getByRole('row', { name: new RegExp(name) })
      await expect(row).toBeVisible({ timeout: 15_000 })
      await openRowKebab(row, /Edit execution target/i)
      await expect(auditorApp.getByRole('menuitem', { name: /Edit execution target/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(auditorApp.getByRole('menuitem', { name: /Delete execution target/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    } finally {
      await deleteExecutionTargetViaApi(app, created.id)
    }
  })

  test('auditor: enable/disable toggle is aria-disabled with tooltip', async ({ app, auditorApp }) => {
    test.skip(
      !(await isExecutionPlaneListReachable(app)),
      'Execution Plane API is not available in this environment (compose CI does not start execution-plane-api)'
    )

    const name = buildUniqueName('e2e-et-perm-toggle')
    const created = await createExecutionTargetViaApi(app, { name })

    try {
      await auditorApp.goto(toAppUrl('/execution-plane'))
      await expect(auditorApp.getByRole('heading', { level: 1, name: 'Execution Plane' })).toBeVisible()

      await auditorApp.getByPlaceholder('Filter by name').fill(name)
      await auditorApp.getByRole('button', { name: 'Apply filter' }).click()

      const row = auditorApp.getByRole('row', { name: new RegExp(name) })
      await expect(row).toBeVisible({ timeout: 15_000 })

      const toggle = row.getByRole('switch', { name: `Toggle ${name}` })
      // Permission gating uses aria-disabled (not native disabled) so tooltips still receive hover.
      // Playwright's toBeDisabled() treats aria-disabled as disabled, so assert the attribute only.
      // PF Switch hides the input behind a styled span — force hover like credential enable toggles.
      await expect(toggle).toHaveAttribute('aria-disabled', 'true')
      await toggle.hover({ force: true })
      await expect(auditorApp.getByRole('tooltip').filter({ hasText: 'execution_target:update' })).toBeVisible()
    } finally {
      await deleteExecutionTargetViaApi(app, created.id)
    }
  })

  test('viewer: direct URL to Execution Plane list shows access denied', async ({ viewerApp }) => {
    await viewerApp.goto(toAppUrl('/execution-plane'))
    await expect(viewerApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })

  test('user: direct URL to Execution Plane list shows access denied', async ({ userApp }) => {
    await userApp.goto(toAppUrl('/execution-plane'))
    await expect(userApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })

  test('viewer: direct URL to Configure execution target shows access denied', async ({ viewerApp }) => {
    await viewerApp.goto(toAppUrl('/execution-plane/create'))
    await expect(viewerApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })

  test('user: direct URL to Configure execution target shows access denied', async ({ userApp }) => {
    await userApp.goto(toAppUrl('/execution-plane/create'))
    await expect(userApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })

  test('auditor: direct URL to Configure execution target shows access denied', async ({ auditorApp }) => {
    await auditorApp.goto(toAppUrl('/execution-plane/create'))
    await expect(auditorApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })

  test('viewer: direct URL to Edit execution target shows access denied', async ({ viewerApp }) => {
    await viewerApp.goto(toAppUrl('/execution-plane/a1000000-0000-4000-8000-000000000002/edit'))
    await expect(viewerApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })

  test('auditor: direct URL to Edit execution target shows access denied', async ({ auditorApp }) => {
    await auditorApp.goto(toAppUrl('/execution-plane/a1000000-0000-4000-8000-000000000002/edit'))
    await expect(auditorApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible()
  })
})

// ── Action gating — Access Management ────────────────────────────────────

test.describe('Permission gating — Access Management actions', () => {
  test('auditor: Create group button is disabled', async ({ auditorApp }) => {
    await auditorApp.goto(toAppUrl(`${AM_URL}/groups`))
    await expect(auditorApp.getByRole('tab', { name: /Groups/i })).toBeVisible()

    const createButton = auditorApp.getByRole('button', { name: /Create group/i })
    await expect(createButton).toBeVisible()
    // aria-disabled is set after the permissions API resolves — give it extra time
    await expect(createButton).toHaveAttribute('aria-disabled', 'true', { timeout: 20_000 })
  })

  test('auditor: Create user button is disabled', async ({ auditorApp }) => {
    await auditorApp.goto(toAppUrl(`${AM_URL}/users`))
    await expect(auditorApp.getByRole('tab', { name: /Users/i })).toBeVisible()

    const createButton = auditorApp.getByRole('button', { name: /Create user/i })
    await expect(createButton).toBeVisible()
    await expect(createButton).toHaveAttribute('aria-disabled', 'true')
  })

  test('user: Create group button is disabled', async ({ userApp }) => {
    await userApp.goto(toAppUrl(`${AM_URL}/groups`))
    await expect(userApp.getByRole('tab', { name: /Groups/i })).toBeVisible()

    const createButton = userApp.getByRole('button', { name: /Create group/i })
    await expect(createButton).toBeVisible()
    // aria-disabled is set after the permissions API resolves — give it extra time
    await expect(createButton).toHaveAttribute('aria-disabled', 'true', { timeout: 20_000 })
  })

  test('user: Create user button is disabled with tooltip', async ({ userApp }) => {
    await userApp.goto(toAppUrl(`${AM_URL}/users`))
    await expect(userApp.getByRole('tab', { name: /Users/i })).toBeVisible()

    const createButton = userApp.getByRole('button', { name: /Create user/i })
    await expect(createButton).toBeVisible()
    // aria-disabled is set after the permissions API resolves — give it extra time
    await expect(createButton).toHaveAttribute('aria-disabled', 'true', { timeout: 20_000 })

    await createButton.hover()
    await expect(userApp.getByRole('tooltip').filter({ hasText: 'user:create' })).toBeVisible()
  })
})

// ── Action gating — Detail page header actions ───────────────────────────

test.describe('Permission gating — Detail page header actions', () => {
  const E2E_USER_PASSWORD = 'E2eTestP@ssw0rd!'

  test('auditor: user detail Edit and kebab actions are aria-disabled', async ({ app, auditorApp }) => {
    // This test depends on 3-4 sequential, unbatched /authz/can_i round trips
    // (useUserPermissions + useUserDetailPermissions) resolving against the
    // real backend. The default 60s test budget plus 15-20s per-assertion
    // timeouts leaves little headroom under CI load, which has caused
    // intermittent timeouts here. Give the whole test more room.
    test.setTimeout(90_000)

    const username = buildUniqueName('e2e-perm-user-detail')
    const user = await createUserViaApi(app, { username, password: E2E_USER_PASSWORD })
    if (!user) throw new Error('createUserViaApi failed')

    try {
      await auditorApp.goto(toAppUrl(`${AM_URL}/users/${user.id}`))
      await expect(auditorApp.getByRole('heading', { level: 1, name: username })).toBeVisible()

      // aria-disabled is set after the permissions API resolves — give it extra time
      await expect(auditorApp.getByRole('link', { name: 'Edit user' })).toHaveAttribute('aria-disabled', 'true', {
        timeout: 30_000,
      })

      await auditorApp.getByRole('button', { name: 'User actions' }).click()
      await expect(auditorApp.getByRole('menuitem', { name: 'Revoke tokens' })).toHaveAttribute(
        'aria-disabled',
        'true',
        { timeout: 20_000 }
      )
      await expect(auditorApp.getByRole('menuitem', { name: 'Delete user' })).toHaveAttribute('aria-disabled', 'true', {
        timeout: 20_000,
      })
    } finally {
      await deleteUserViaApi(app, user.id)
    }
  })

  test('auditor: group detail Edit and kebab actions are aria-disabled', async ({ app, auditorApp }) => {
    const groupId = await createGroupViaApi(app, { name: buildUniqueName('e2e-perm-group-detail') })
    if (!groupId) throw new Error('createGroupViaApi failed')

    try {
      await auditorApp.goto(toAppUrl(`${AM_URL}/groups/${groupId}`))
      await expect(auditorApp.getByRole('heading', { level: 1 })).toBeVisible()

      // aria-disabled is set after the permissions API resolves — give it extra time
      await expect(auditorApp.getByRole('button', { name: 'Edit group' })).toHaveAttribute('aria-disabled', 'true', {
        timeout: 20_000,
      })

      await auditorApp.getByRole('button', { name: 'Group actions' }).click()
      await expect(auditorApp.getByRole('menuitem', { name: 'Delete group' })).toHaveAttribute(
        'aria-disabled',
        'true',
        { timeout: 20_000 }
      )
    } finally {
      await deleteGroupViaApi(app, groupId)
    }
  })

  test('auditor: project detail Edit and kebab actions are aria-disabled', async ({ app, auditorApp }) => {
    const project = await ensureProject(app, buildUniqueName('e2e-perm-project-detail'))
    if (!project) throw new Error('ensureProject failed')

    try {
      await auditorApp.goto(toAppUrl(`${AM_URL}/projects/${project.id}`))
      await expect(auditorApp.getByRole('heading', { level: 1, name: project.name })).toBeVisible()

      await expect(auditorApp.getByRole('button', { name: 'Edit project' })).toHaveAttribute('aria-disabled', 'true')

      const projectActions = auditorApp.getByRole('button', { name: 'Project actions' })
      await expect(projectActions).toBeVisible({ timeout: 15_000 })
      await projectActions.click()
      await expect(auditorApp.getByRole('menuitem', { name: 'Delete project' })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    } finally {
      const token = await getAuthToken(app)
      if (token) await apiRequest(app, 'delete', `/projects/${project.id}`, { token })
    }
  })

  test('auditor: identity provider detail Edit and kebab actions are aria-disabled', async ({ app, auditorApp }) => {
    // This test depends on several sequential, unbatched /authz/can_i round trips
    // resolving against the real backend. The default 60s test budget plus 10s
    // per-assertion timeouts leaves little headroom under CI load, which has caused
    // intermittent timeouts here. Give the whole test more room.
    test.setTimeout(90_000)

    const idpName = buildUniqueName('e2e-perm-idp-detail')
    const idp = await createIdentityProviderViaApi(app, {
      name: idpName,
      enabled: false,
      configuration: {
        provider_type: 'oidc',
        client_id: 'e2e-test',
        client_secret: 'e2e-secret',
        issuer_url: 'https://idp.example.com',
        redirect_uri: `${appBaseUrl}/auth/callback`,
      },
    })
    if (!idp) throw new Error('createIdentityProviderViaApi failed')

    try {
      await auditorApp.goto(toAppUrl(`${AUTH_URL}/identity-providers/${idp.id}`))
      await expect(auditorApp.getByRole('heading', { level: 1, name: idpName })).toBeVisible()

      // aria-disabled is set after the permissions API resolves — give it extra time
      await expect(auditorApp.getByRole('link', { name: 'Edit provider' })).toHaveAttribute('aria-disabled', 'true', {
        timeout: 30_000,
      })

      await auditorApp.getByRole('button', { name: 'Identity provider actions' }).click()
      await expect(auditorApp.getByRole('menuitem', { name: 'Edit group mapping' })).toHaveAttribute(
        'aria-disabled',
        'true',
        { timeout: 20_000 }
      )
      await expect(auditorApp.getByRole('menuitem', { name: 'Revoke tokens' })).toHaveAttribute(
        'aria-disabled',
        'true',
        {
          timeout: 20_000,
        }
      )
      await expect(auditorApp.getByRole('menuitem', { name: 'Delete provider' })).toHaveAttribute(
        'aria-disabled',
        'true',
        { timeout: 20_000 }
      )
    } finally {
      await deleteIdentityProviderViaApi(app, idp.id)
    }
  })
})

// ── Action gating — Service Accounts ───────────────────────────────────

test.describe('Permission gating — Service Account actions', () => {
  test('auditor: Create service account button is disabled', async ({ app, auditorApp }) => {
    const sa = await createServiceAccountViaApi(app, buildUniqueName('e2e-perm-sa'))

    try {
      await auditorApp.goto(toAppUrl(`${AM_URL}/service-accounts`))
      await expect(auditorApp.getByRole('tab', { name: /Service Accounts/i })).toBeVisible()

      const createButton = auditorApp.getByRole('button', { name: /Create service account/i })
      await expect(createButton).toBeVisible({ timeout: 15_000 })
      // aria-disabled is set after the permissions API resolves — give it extra time
      await expect(createButton).toHaveAttribute('aria-disabled', 'true', { timeout: 20_000 })
    } finally {
      await deleteServiceAccountViaApi(app, sa.id)
    }
  })

  test('user: Service Accounts tab is not visible', async ({ userApp }) => {
    await userApp.goto(toAppUrl(`${AM_URL}/users`))
    await expect(userApp.getByRole('tab', { name: /Users/i })).toBeVisible()

    await expect(userApp.getByRole('tab', { name: /Service Accounts/i })).not.toBeVisible()
  })

  test('viewer: direct URL to Service Accounts shows access denied', async ({ viewerApp }) => {
    await viewerApp.goto(toAppUrl(`${AM_URL}/service-accounts`))

    // The route guard renders after the permissions API resolves — give it extra time
    await expect(viewerApp.getByRole('heading', { name: 'Access denied', level: 2 })).toBeVisible({
      timeout: 20_000,
    })
  })
})

// ── Action gating — Identity Providers ───────────────────────────────────

test.describe('Permission gating — Identity Provider actions', () => {
  test('auditor: Add OIDC provider button is disabled with tooltip', async ({ auditorApp }) => {
    await auditorApp.goto(toAppUrl(`${AUTH_URL}`))
    await expect(auditorApp.getByRole('heading', { name: 'Identity Providers', level: 1 })).toBeVisible()

    const addButton = auditorApp.getByRole('button', { name: /Add OIDC provider/i })
    await expect(addButton).toBeVisible()
    await expect(addButton).toHaveAttribute('aria-disabled', 'true')

    await addButton.hover()
    await expect(auditorApp.getByRole('tooltip').filter({ hasText: 'identity-provider:create' })).toBeVisible()
  })

  test('auditor: IdP row actions are aria-disabled', async ({ app, auditorApp }) => {
    const idpName = buildUniqueName('e2e-perm-idp')
    const idp = await createIdentityProviderViaApi(app, {
      name: idpName,
      enabled: false,
      configuration: {
        provider_type: 'oidc',
        client_id: 'e2e-test',
        client_secret: 'e2e-secret',
        issuer_url: 'https://idp.example.com',
        redirect_uri: `${appBaseUrl}/auth/callback`,
      },
    })
    if (!idp) throw new Error('createIdentityProviderViaApi failed')

    try {
      await auditorApp.goto(toAppUrl(`${AUTH_URL}`))
      await expect(auditorApp.getByRole('heading', { name: 'Identity Providers', level: 1 })).toBeVisible()

      // The identity-providers table is one unfiltered page of 20 sorted by `name`
      // ascending, so the row seeded above only appears while fewer than 20
      // providers sort before it. `pagination.spec.ts` seeds 21 named
      // `e2e-pag-…-idp-N`, and `e2e-pag` sorts before `e2e-perm`, so for as long as
      // that spec's `beforeAll`/`afterAll` window overlaps this test the row is on
      // page 2 and never renders. Filtering by name puts it back deterministically.
      await auditorApp.getByPlaceholder('Filter by name').fill(idpName)
      await auditorApp.getByRole('button', { name: 'Apply filter' }).click()

      const idpRow = auditorApp
        .getByRole('grid', { name: 'Identity providers table' })
        .getByRole('row', { name: new RegExp(idpName) })
      await expect(idpRow).toBeVisible({ timeout: 15_000 })
      // A forced click skips every actionability wait, so it lands even while the
      // list query is replacing the row — the handler never runs and the menu stays
      // shut.
      await openRowKebab(idpRow, /Edit provider/i)

      await expect(auditorApp.getByRole('menuitem', { name: /Edit provider/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
      await expect(auditorApp.getByRole('menuitem', { name: /Delete/i })).toHaveAttribute('aria-disabled', 'true')
      await expect(auditorApp.getByRole('menuitem', { name: /Revoke tokens/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    } finally {
      await deleteIdentityProviderViaApi(app, idp.id)
    }
  })
})

// ── Action gating — Builder ──────────────────────────────────────────────

test.describe('Permission gating — Builder read-only', () => {
  test('viewer: builder shows read-only info alert', async ({ app, viewerApp }) => {
    const { id: workflowId } = await createTestWorkflow(app)

    try {
      await viewerApp.goto(toAppUrl(`/workflow-builder/${workflowId}`))
      await viewerApp.getByRole('navigation', { name: 'Main navigation' }).waitFor()

      await expect(viewerApp.getByRole('heading', { name: /read-only mode/i, level: 4 })).toBeVisible({
        timeout: 15_000,
      })
    } finally {
      await deleteTestWorkflow(app, workflowId)
    }
  })

  test('auditor: builder shows read-only info alert', async ({ app, auditorApp }) => {
    const { id: workflowId } = await createTestWorkflow(app)

    try {
      await auditorApp.goto(toAppUrl(`/workflow-builder/${workflowId}`))
      await auditorApp.getByRole('navigation', { name: 'Main navigation' }).waitFor()

      await expect(auditorApp.getByRole('heading', { name: /read-only mode/i, level: 4 })).toBeVisible({
        timeout: 15_000,
      })
    } finally {
      await deleteTestWorkflow(app, workflowId)
    }
  })

  test('viewer: Duplicate workflow in builder kebab is aria-disabled with tooltip', async ({ app, viewerApp }) => {
    const { id: workflowId } = await createTestWorkflow(app)

    try {
      await viewerApp.goto(toAppUrl(`/workflow-builder/${workflowId}`))
      await viewerApp.getByRole('navigation', { name: 'Main navigation' }).waitFor()
      await expect(viewerApp.getByRole('heading', { name: /read-only mode/i, level: 4 })).toBeVisible({
        timeout: 15_000,
      })

      await viewerApp.getByRole('button', { name: 'Workflow actions' }).click()
      const duplicateItem = viewerApp.getByRole('menuitem', { name: /Duplicate workflow/i })
      await expect(duplicateItem).toHaveAttribute('aria-disabled', 'true')

      await duplicateItem.hover()
      await expect(viewerApp.getByRole('tooltip').filter({ hasText: 'workflow:create' })).toBeVisible()
    } finally {
      await deleteTestWorkflow(app, workflowId)
    }
  })

  test('auditor: Duplicate workflow in builder kebab is aria-disabled', async ({ app, auditorApp }) => {
    const { id: workflowId } = await createTestWorkflow(app)

    try {
      await auditorApp.goto(toAppUrl(`/workflow-builder/${workflowId}`))
      await auditorApp.getByRole('navigation', { name: 'Main navigation' }).waitFor()
      await expect(auditorApp.getByRole('heading', { name: /read-only mode/i, level: 4 })).toBeVisible({
        timeout: 15_000,
      })

      await auditorApp.getByRole('button', { name: 'Workflow actions' }).click()
      await expect(auditorApp.getByRole('menuitem', { name: /Duplicate workflow/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    } finally {
      await deleteTestWorkflow(app, workflowId)
    }
  })
})
