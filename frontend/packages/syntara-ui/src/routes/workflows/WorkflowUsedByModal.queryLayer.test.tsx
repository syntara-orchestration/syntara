import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { WorkflowUsedByModal } from './WorkflowUsedByModal'

/**
 * Pagination and staleness coverage for the Used-By modal using the REAL query layer, the REAL
 * `PaginationFooter` and a network whose responses the test releases by hand.
 *
 * `WorkflowUsedByModal.test.tsx` mocks the hook and the footer, so it can only assert the guard with
 * a static `isFetching: true`. Here `isFetching` is produced by TanStack Query itself, which is what
 * reproduces the original race: with `keepPreviousData` the on-screen response (and its `next`
 * cursor) is still the old page while the next page loads.
 */

// openapi-fetch captures `globalThis.fetch` when `client.tsx` is first imported, so the deferred
// network must be installed before any import runs.
const network = await vi.hoisted(async () => (await import('../../test/deferredFetch')).installDeferredFetch())

vi.mock('../../stores/useAuthStore', () => {
  const state = { accessToken: 'test-token', ensureValidToken: () => Promise.resolve() }
  const useAuthStore = Object.assign(
    (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
    {
      getState: () => state,
    }
  )
  return { useAuthStore }
})

const WORKFLOW = 'wf-1'
const TOTAL = 25

type PageSpec = { first: number; size: number; next: string | null; prev: string | null }

/** Three pages of ten, ten and five rows. Cursor `cN` addresses page N. */
const PAGE_1: PageSpec = { first: 1, size: 10, next: 'c2', prev: null }
const PAGE_2: PageSpec = { first: 11, size: 10, next: 'c3', prev: 'c1' }
const PAGE_3: PageSpec = { first: 21, size: 5, next: null, prev: 'c2' }

function pageBody({ first, size, next, prev }: PageSpec, total = TOTAL) {
  return {
    referencing_parent_count: total,
    visible_parent_count: total,
    resources: Array.from({ length: size }, (_, i) => ({
      id: `p${first + i}`,
      name: `Parent ${first + i}`,
      published_version_number: 1,
    })),
    next,
    prev,
  }
}

/** Pending request for `workflowId` whose cursor (and optionally limit) match. `null` means "no cursor". */
function pendingPage(cursor: string | null, workflowId = WORKFLOW, limit?: string) {
  return network
    .pending()
    .find(
      (request) =>
        request.url.pathname.endsWith(`/workflows/${workflowId}/used_by`) &&
        request.url.searchParams.get('cursor') === cursor &&
        (limit === undefined || request.url.searchParams.get('limit') === limit)
    )
}

function requestsFor(cursor: string | null, workflowId = WORKFLOW) {
  return network.requests.filter(
    (request) =>
      request.url.pathname.endsWith(`/workflows/${workflowId}/used_by`) &&
      request.url.searchParams.get('cursor') === cursor
  )
}

async function respondPage(cursor: string | null, body: unknown, workflowId = WORKFLOW, limit?: string) {
  const request = await waitFor(() => {
    const found = pendingPage(cursor, workflowId, limit)
    expect(found).toBeDefined()
    return found!
  })
  act(() => request.respondJson(body))
}

const nextButton = () => screen.getByRole('button', { name: 'Go to next page' })
const prevButton = () => screen.getByRole('button', { name: 'Go to previous page' })
const rangeToggle = (range: string) => screen.getByRole('button', { name: new RegExp(`^${range} of ${TOTAL}`) })
const loadingRows = () => screen.queryByRole('progressbar', { name: 'Loading workflows' })

let queryClient: QueryClient

function renderModal(workflowId = WORKFLOW) {
  return render(
    <QueryClientProvider client={queryClient}>
      <WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId={workflowId} />
    </QueryClientProvider>
  )
}

/** Open the modal on page 1 and leave it fully loaded. */
async function openPageOne() {
  const user = userEvent.setup()
  renderModal()
  await respondPage(null, pageBody(PAGE_1))
  await screen.findByText('Parent 1')
  return user
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  queryClient.clear()
  network.reset()
})

describe('WorkflowUsedByModal pagination while a page is loading (real query layer)', () => {
  it('advances the cursor and page counter only once when Next is clicked again before the page 2 response arrives', async () => {
    const user = await openPageOne()
    expect(rangeToggle('1 - 10')).toBeInTheDocument()

    await user.click(nextButton()) // first click: starts the page 2 request
    await waitFor(() => expect(pendingPage('c2')).toBeDefined())
    // Placeholder data: the previous page's `next` cursor is still what the footer would use.
    await user.click(nextButton()) // second click while page 2 is pending
    await user.click(nextButton()) // and a third

    expect(requestsFor('c2')).toHaveLength(1)
    expect(requestsFor('c3')).toHaveLength(0)
    // The label has not run ahead of the rows: still the range for page 2, never page 3's "21 - 25".
    expect(rangeToggle('11 - 20')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^21 - 25 of/ })).not.toBeInTheDocument()

    await respondPage('c2', pageBody(PAGE_2))

    // Page 2's rows sit under the page 2 label.
    expect(await screen.findByText('Parent 11')).toBeInTheDocument()
    expect(screen.getByText('Parent 20')).toBeInTheDocument()
    expect(screen.queryByText('Parent 1')).not.toBeInTheDocument()
    expect(rangeToggle('11 - 20')).toBeInTheDocument()
  })

  it('ignores a keyboard activation of the focused Next button while the page is loading', async () => {
    const user = await openPageOne()

    await user.click(nextButton())
    await waitFor(() => expect(pendingPage('c2')).toBeDefined())
    expect(nextButton()).toHaveFocus()

    await user.keyboard('{Enter}')
    await user.keyboard(' ')

    expect(requestsFor('c2')).toHaveLength(1)
    expect(requestsFor('c3')).toHaveLength(0)
    expect(rangeToggle('11 - 20')).toBeInTheDocument()

    await respondPage('c2', pageBody(PAGE_2))
    expect(await screen.findByText('Parent 11')).toBeInTheDocument()
    expect(rangeToggle('11 - 20')).toBeInTheDocument()
  })

  it('treats a double-click on Next as a single page change', async () => {
    const user = await openPageOne()

    await user.dblClick(nextButton())
    await waitFor(() => expect(pendingPage('c2')).toBeDefined())

    expect(requestsFor('c2')).toHaveLength(1)
    expect(requestsFor('c3')).toHaveLength(0)
    expect(rangeToggle('11 - 20')).toBeInTheDocument()

    await respondPage('c2', pageBody(PAGE_2))
    expect(await screen.findByText('Parent 11')).toBeInTheDocument()
    expect(rangeToggle('11 - 20')).toBeInTheDocument()
  })

  it('keeps the pager mounted and keyboard focus on Next across the whole page change', async () => {
    const user = await openPageOne()
    const next = nextButton()

    await user.click(next)
    await waitFor(() => expect(pendingPage('c2')).toBeDefined())

    // While loading: same DOM node, still focused, and the rows area shows a spinner instead of old rows.
    expect(nextButton()).toBe(next)
    expect(next).toHaveFocus()
    expect(next).toBeEnabled()
    expect(loadingRows()).toBeInTheDocument()
    expect(screen.queryByText('Parent 1')).not.toBeInTheDocument()

    await respondPage('c2', pageBody(PAGE_2))
    await screen.findByText('Parent 11')

    // After loading: still the very same element, still focused, spinner gone.
    expect(nextButton()).toBe(next)
    expect(next).toHaveFocus()
    expect(loadingRows()).not.toBeInTheDocument()
  })

  it('keeps paging correctly after a guarded double-click: page 3 loads and Next is then unavailable', async () => {
    const user = await openPageOne()

    await user.click(nextButton())
    await user.click(nextButton())
    await respondPage('c2', pageBody(PAGE_2))
    await screen.findByText('Parent 11')

    await user.click(nextButton())
    await waitFor(() => expect(pendingPage('c3')).toBeDefined())
    expect(requestsFor('c3')).toHaveLength(1)
    await respondPage('c3', pageBody(PAGE_3))

    expect(await screen.findByText('Parent 21')).toBeInTheDocument()
    expect(screen.getByText('Parent 25')).toBeInTheDocument()
    expect(rangeToggle('21 - 25')).toBeInTheDocument()
    expect(nextButton()).toBeDisabled()
  })

  it('pages back with Previous and ignores a second Previous while the earlier page loads', async () => {
    const user = await openPageOne()
    await user.click(nextButton())
    await respondPage('c2', pageBody(PAGE_2))
    await screen.findByText('Parent 11')
    await user.click(nextButton())
    await respondPage('c3', pageBody(PAGE_3))
    await screen.findByText('Parent 21')

    await user.click(prevButton()) // back to page 2 (cursor c2 is cached, so it refetches in the background)
    await waitFor(() => expect(requestsFor('c2')).toHaveLength(2))
    await user.click(prevButton()) // second click while page 2 is still loading
    await user.click(prevButton())

    // No jump to page 1 (cursor c1) and the counter did not move past page 2.
    expect(requestsFor('c1')).toHaveLength(0)
    expect(prevButton()).toHaveFocus()

    await respondPage('c2', pageBody(PAGE_2))
    expect(await screen.findByText('Parent 11')).toBeInTheDocument()
    expect(rangeToggle('11 - 20')).toBeInTheDocument()

    // And Previous still works afterwards.
    await user.click(prevButton())
    await respondPage('c1', pageBody(PAGE_1))
    expect(await screen.findByText('Parent 1')).toBeInTheDocument()
    expect(rangeToggle('1 - 10')).toBeInTheDocument()
    expect(prevButton()).toBeDisabled()
  })
})

describe('WorkflowUsedByModal does not show another workflow or page size rows while loading (real query layer)', () => {
  function ModalHost() {
    const [openId, setOpenId] = useState<string | null>(null)
    return (
      <>
        <button type="button" onClick={() => setOpenId('wf-a')}>
          Open A
        </button>
        <button type="button" onClick={() => setOpenId('wf-b')}>
          Open B
        </button>
        {openId && <WorkflowUsedByModal isOpen onClose={() => setOpenId(null)} workflowId={openId} />}
      </>
    )
  }

  it('shows a loading state, not the previous workflow rows, when the modal is reopened for another workflow', async () => {
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={queryClient}>
        <ModalHost />
      </QueryClientProvider>
    )

    await user.click(screen.getByRole('button', { name: 'Open A' }))
    await respondPage(null, { ...pageBody(PAGE_1), referencing_parent_count: 4, visible_parent_count: 4 }, 'wf-a')
    expect(await screen.findByText('Parent 1')).toBeInTheDocument()
    expect(screen.getByText(/4 published workflows use this workflow/)).toBeInTheDocument()

    // The dialog has a header close icon and a footer "Close" button; use the footer one.
    await user.click(within(screen.getByRole('dialog')).getByText('Close'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Open B' }))
    await waitFor(() => expect(pendingPage(null, 'wf-b')).toBeDefined())

    // Workflow B has not answered yet: nothing from workflow A may be visible.
    expect(screen.queryByText('Parent 1')).not.toBeInTheDocument()
    expect(screen.queryByText(/4 published workflows use this workflow/)).not.toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Loading workflows' })).toBeInTheDocument()

    act(() =>
      pendingPage(null, 'wf-b')!.respondJson({
        ...pageBody({ first: 101, size: 2, next: null, prev: null }),
        referencing_parent_count: 2,
        visible_parent_count: 2,
      })
    )
    expect(await screen.findByText('Parent 101')).toBeInTheDocument()
    expect(screen.getByText(/2 published workflows use this workflow/)).toBeInTheDocument()
  })

  it('restarts from page 1 with no cursor and hides the old rows when the page size changes', async () => {
    const user = await openPageOne()
    await user.click(nextButton())
    await respondPage('c2', pageBody(PAGE_2))
    await screen.findByText('Parent 11')

    await user.click(rangeToggle('11 - 20'))
    await user.click(await screen.findByText('20 per page'))

    // A fresh first-page request at the new size, without the old page-2 cursor.
    await waitFor(() => expect(pendingPage(null, WORKFLOW, '20')).toBeDefined())
    expect(requestsFor('c3')).toHaveLength(0)
    expect(screen.queryByText('Parent 11')).not.toBeInTheDocument()
    expect(loadingRows()).toBeInTheDocument()

    await respondPage(null, pageBody({ first: 1, size: 20, next: 'c2-20', prev: null }), WORKFLOW, '20')
    expect(await screen.findByText('Parent 20')).toBeInTheDocument()
    expect(rangeToggle('1 - 20')).toBeInTheDocument()
  })
})

describe('WorkflowUsedByModal sanity: query layer is real', () => {
  it('requests the first page with the default page size and no cursor', async () => {
    renderModal()
    await waitFor(() => expect(network.requests).toHaveLength(1))
    const [request] = network.requests
    expect(request.url.pathname).toBe(`/api/v1/workflows/${WORKFLOW}/used_by`)
    expect(request.url.searchParams.get('limit')).toBe('10')
    expect(request.url.searchParams.has('cursor')).toBe(false)
    expect(within(document.body).getByRole('progressbar', { name: 'Loading workflows' })).toBeInTheDocument()
  })
})
