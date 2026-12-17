import { createMemoryHistory } from '@tanstack/react-router'
import { describe, expect, it } from 'vitest'

import { tanstackRouter } from './tanstackRouter'

function parseLocation(path: string, search: URLSearchParams) {
  const history = createMemoryHistory({ initialEntries: [`${path}?${search}`] })
  return tanstackRouter.parseLocation(history.location)
}

describe('router search parameters', () => {
  it.each(['123', '9e9248', '1e999', 'true', 'null', 'Infinity', 'deploy + verify & review', '"quoted"'])(
    'preserves the literal workflow name filter %s',
    (term) => {
      const search = new URLSearchParams({ 'name[contains]': term, sort: '-name', is_enabled: 'false' })

      const location = parseLocation('/workflows', search)

      expect(location.search).toMatchObject({ 'name[contains]': term, sort: '-name', is_enabled: false })
      expect(new URLSearchParams(location.searchStr).get('name[contains]')).toBe(term)
    }
  )

  it('keeps TanStack decoding and serialization for other search parameters', () => {
    const search = new URLSearchParams({ cursor: 'next-page', page: '2', enabled: 'true', selection: '["one","two"]' })

    const location = parseLocation('/executions', search)

    expect(location.search).toEqual({ cursor: 'next-page', page: 2, enabled: true, selection: ['one', 'two'] })
    expect(new URLSearchParams(location.searchStr)).toEqual(search)
  })
})
