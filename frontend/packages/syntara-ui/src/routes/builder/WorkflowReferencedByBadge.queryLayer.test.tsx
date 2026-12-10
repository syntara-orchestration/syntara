import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { WorkflowReferencedByBadge } from './WorkflowReferencedByBadge'

/**
 * The builder badge is the one caller whose `workflowId` can change while its modal is open
 * (the title slot is not remounted on a workflow route change). The Used-By modal keeps its cursor
 * and page in local state, so without a reset the new workflow's first request reused the previous
 * workflow's cursor. Real query layer, real modal, real footer; the network is released by hand.
 *
 * The bug is only reachable when the next workflow's count is already cached (a workflow visited
 * earlier). Otherwise the badge's own lookup is loading, reports a zero count and unmounts the
 * modal, which then remounts with fresh state. `WarmedCount` primes that cache for `wf-b`.
 */

// openapi-fetch captures `globalThis.fetch` when `client.tsx` is first imported.
const network = await vi.hoisted(async () => (await import('../../test/deferredFetch')).installDeferredFetch())

vi.mock('../../stores/useAuthStore', () => {
  const state = { accessToken: 'test-token', ensureValidToken: () => Promise.resolve() }
  const useAuthStore = Object.assign(
    (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
    { getState: () => state }
  )
  return { useAuthStore }
})

type Page = { rows: string[]; next: string | null; prev: string | null }

/** Workflow A has 25 parents over pages of 10; workflow B has 3. Cursor `cN` addresses A's page N. */
const A_PAGES: Record<string, Page> = {
  '': { rows: range('A', 1, 10), next: 'c2', prev: null },
  c2: { rows: range('A', 11, 20), next: 'c3', prev: 'c1' },
  c3: { rows: range('A', 21, 25), next: null, prev: 'c2' },
}
const B_PAGE: Page = { rows: ['B1', 'B2', 'B3'], next: null, prev: null }

function range(prefix: string, from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`)
}

function bodyFor(workflowId: string, cursor: string | null) {
  const isA = workflowId === 'wf-a'
  const page = isA ? A_PAGES[cursor ?? ''] : B_PAGE
  const total = isA ? 25 : 3
  return {
    referencing_parent_count: total,
    visible_parent_count: total,
    resources: page.rows.map((name) => ({ id: name, name, published_version_number: 1 })),
    next: page.next,
    prev: page.prev,
  }
}

const workflowOf = (url: URL) => /\/workflows\/([^/]+)\/used_by$/.exec(url.pathname)?.[1] ?? ''

/** Releases every pending request with the body for its workflow and cursor. */
async function settleAll() {
  await waitFor(() => expect(network.pending().length).toBeGreaterThan(0))
  act(() => {
    for (const request of network.pending()) {
      request.respondJson(bodyFor(workflowOf(request.url), request.url.searchParams.get('cursor')))
    }
  })
}

const requestsFor = (workflowId: string) => network.requests.filter((request) => workflowOf(request.url) === workflowId)

let queryClient: QueryClient

/** Primes the same query the badge uses for `wf-b`, standing in for an earlier visit to that workflow. */
function WarmedCount() {
  return <WorkflowReferencedByBadge workflowId="wf-b" />
}

function tree(workflowId: string) {
  return (
    <QueryClientProvider client={queryClient}>
      <WorkflowReferencedByBadge workflowId={workflowId} />
      <WarmedCount />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  queryClient.clear()
  network.reset()
})

describe('WorkflowReferencedByBadge modal when the workflow changes while it is open', () => {
  async function openModalOnPageTwo() {
    const user = userEvent.setup()
    const view = render(tree('wf-a'))
    await settleAll()
    await user.click(await screen.findByRole('button', { name: /Used by 25 published workflows/ }))
    await settleAll()
    await screen.findByText('A1')
    await user.click(screen.getByRole('button', { name: 'Go to next page' }))
    await settleAll()
    await screen.findByText('A11')
    expect(screen.getByRole('button', { name: /^11 - 20 of 25/ })).toBeInTheDocument()
    return { user, view }
  }

  it('starts the new workflow on its first page with no cursor, and never shows the previous workflow or range', async () => {
    const { view } = await openModalOnPageTwo()

    view.rerender(tree('wf-b'))

    // The first thing sent for B is its own first page, not A's page-2 cursor.
    await waitFor(() => expect(requestsFor('wf-b').length).toBeGreaterThan(0))
    for (const request of requestsFor('wf-b')) {
      expect(request.url.searchParams.get('cursor')).toBeNull()
    }

    // While B loads: A's rows, summary and range are gone and the loading state is shown.
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByText('A11')).not.toBeInTheDocument()
    expect(within(dialog).queryByText(/25 published workflows/)).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: /11 - 20 of 25/ })).not.toBeInTheDocument()

    await settleAll()

    expect(await within(dialog).findByText('B1')).toBeInTheDocument()
    expect(within(dialog).getByText('B3')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: /^1 - 3 of 3/ })).toBeInTheDocument()
    expect(within(dialog).queryByText(/11 - 3 of 3/)).not.toBeInTheDocument()
  })

  it('keeps one accessible dialog with focus inside it, and Close still dismisses it', async () => {
    const { user, view } = await openModalOnPageTwo()

    view.rerender(tree('wf-b'))
    await settleAll()
    await screen.findByText('B1')

    const dialogs = screen.getAllByRole('dialog')
    expect(dialogs).toHaveLength(1)
    const dialog = dialogs[0]
    // Focus is inside the remounted modal (on its header close button), and Tab moves on within it
    // (to the scrollable table region) rather than to the page behind.
    expect(within(dialog).getAllByRole('button', { name: 'Close' })[0]).toHaveFocus()
    await user.tab()
    expect(within(dialog).getByRole('region', { name: /Published workflows that use this workflow/ })).toHaveFocus()

    await user.click(within(dialog).getByText('Close'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})
