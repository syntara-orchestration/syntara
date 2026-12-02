import { describe, expect, it } from 'vitest'

import { tasksRoutes } from './tasks'

describe('tasksRoutes', () => {
  const redirectRoute = tasksRoutes[0]
  const tabRoute = tasksRoutes[1]
  const redirectOpts = redirectRoute.options as { path?: string; beforeLoad?: () => unknown }
  const tabOpts = tabRoute.options as { path?: string }

  it('/tasks beforeLoad returns a redirect to /tasks/approvals with replace', () => {
    expect(redirectOpts.path).toBe('/tasks')
    expect(redirectOpts.beforeLoad).toBeDefined()

    const result = redirectOpts.beforeLoad?.() as { options: { to: string; replace: boolean } }

    expect(result?.options).toMatchObject({
      to: '/tasks/approvals',
      replace: true,
    })
  })

  it('registers /tasks/$tab for the Tasks shell', () => {
    expect(tabOpts.path).toBe('/tasks/$tab')
  })
})
