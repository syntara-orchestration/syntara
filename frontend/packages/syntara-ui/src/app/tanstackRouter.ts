import { createRouter, defaultParseSearch, defaultStringifySearch } from '@tanstack/react-router'

import { buildTanStackRouteTree } from './tanstackRouteTree'

const NAME_CONTAINS_PARAM = 'name[contains]'

function parseSearch(search: string): Record<string, unknown> {
  const parsed: Record<string, unknown> = defaultParseSearch(search)
  if (!Object.hasOwn(parsed, NAME_CONTAINS_PARAM)) return parsed

  const terms = new URLSearchParams(search).getAll(NAME_CONTAINS_PARAM)
  // List name filters send one literal substring to the API.
  if (terms.length === 1) {
    parsed[NAME_CONTAINS_PARAM] = terms[0]
  }
  return parsed
}

function stringifySearch(search: Record<string, unknown>): string {
  const serialized = defaultStringifySearch(search)
  const term = search[NAME_CONTAINS_PARAM]
  if (typeof term !== 'string') return serialized

  // The list filter hooks read the serialized query, so keep the text verbatim here too.
  const params = new URLSearchParams(serialized)
  params.set(NAME_CONTAINS_PARAM, term)
  return `?${params}`
}

/**
 * Module-scoped TanStack Router instance.
 *
 * Created once at import time so it can be used both inside React (via
 * `<RouterProvider router={tanstackRouter} />`) and outside React (imperative
 * `tanstackRouter.navigate(...)` in bridge hooks and UnsavedChangesProvider).
 */
export const tanstackRouter = createRouter({
  routeTree: buildTanStackRouteTree(),
  parseSearch,
  stringifySearch,
  // RouterProvider supplies the current snapshot from FeatureFlagsProvider.
  context: { featureFlags: {} },
})
