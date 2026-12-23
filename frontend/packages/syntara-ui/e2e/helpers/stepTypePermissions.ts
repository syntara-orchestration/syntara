import type { Page } from '../fixtures'

export type StepTypePermissionRead = {
  kind: string
  can_write: boolean
  blocked_by?: { kind: string; label: string; is_project_scoped?: boolean } | null
}

type DenyStepTypeOptions = {
  kind: string
  label: string
  /** Restrict the rewrite to one project's registry request; other projects pass through. */
  projectId?: string
  /** While true, every matching request fails with 503 to exercise the fail-closed retry path. */
  unavailableWhile?: () => boolean
}

/**
 * The builder reads every step-type write verdict from one GET /step_types
 * request, so a denied kind is mocked by rewriting that response.
 *
 * The route glob also catches responses that are not the kinds list (an error
 * body, a future /step_types/{kind} detail path); those are passed through
 * unchanged so the rewrite stays limited to the list response.
 */
export async function denyStepType(app: Page, options: DenyStepTypeOptions): Promise<void> {
  await app.route('**/api/v1/step_types*', async (route) => {
    const requestedProjectId = new URL(route.request().url()).searchParams.get('project_id')
    if (options.projectId !== undefined && requestedProjectId !== options.projectId) {
      await route.continue()
      return
    }
    if (options.unavailableWhile?.()) {
      await route.fulfill({ status: 503, json: { detail: 'Temporarily unavailable' } })
      return
    }
    const response = await route.fetch()
    const body: unknown = await response.json().catch(() => null)
    if (!Array.isArray(body)) {
      await route.fulfill({ response })
      return
    }
    const stepTypes = body as StepTypePermissionRead[]
    const denied = stepTypes.find((stepType) => stepType.kind === options.kind)
    if (denied) {
      denied.can_write = false
      denied.blocked_by = { kind: options.kind, label: options.label, is_project_scoped: true }
    }
    await route.fulfill({ status: response.status(), json: stepTypes })
  })
}
