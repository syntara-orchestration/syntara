import { describe, expect, it } from 'vitest'

import { approvalsRoutes } from './approvals'

describe('approvalsRoutes', () => {
  const route = approvalsRoutes[0]
  const routeOpts = route.options as { path?: string; beforeLoad?: () => unknown }

  it('registers /approvals', () => {
    expect(routeOpts.path).toBe('/approvals')
  })

  it('/approvals beforeLoad returns a redirect to /tasks/approvals with replace', () => {
    expect(routeOpts.beforeLoad).toBeDefined()

    const result = routeOpts.beforeLoad?.() as { options: { to: string; replace: boolean } }

    expect(result?.options).toMatchObject({
      to: '/tasks/approvals',
      replace: true,
    })
  })
})
