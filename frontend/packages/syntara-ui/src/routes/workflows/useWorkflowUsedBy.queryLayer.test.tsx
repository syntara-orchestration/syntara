import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PublishWorkflowDialog } from '../builder/PublishWorkflowDialog'
import { WorkflowReferencedByBadge } from '../builder/WorkflowReferencedByBadge'

import { useWorkflowUsedBy } from './useWorkflowUsedBy'
import { WorkflowDeleteDialog } from './WorkflowDeleteDialog'

/**
 * Regression coverage for the shared `useWorkflowUsedBy` hook using the REAL query layer
 * (`workflowClient` + TanStack Query) and a network whose responses the test releases by hand.
 *
 * The sibling unit tests mock the hook, so they cannot observe what TanStack Query reports while a
 * request is in flight. These tests do: they prove the Delete / Publish dialogs and the
 * "Referenced by" badge never act on (or display) the previous workflow's dependency data when
 * `workflowId` changes, which is the failure `placeholderData: keepPreviousData` would cause if it
 * leaked into consumers that gate on `isLoading`.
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

const WORKFLOW_A = 'wf-a'
const WORKFLOW_B = 'wf-b'
const ACK_LABEL = /I understand this workflow will be deleted/

type UsedByBodyOptions = { visible?: number }

function usedByBody(count: number, { visible = count }: UsedByBodyOptions = {}) {
  return { referencing_parent_count: count, visible_parent_count: visible, resources: [], next: null, prev: null }
}

function pendingUsedByRequest(workflowId: string, matches: (url: URL) => boolean = () => true) {
  return network
    .pending()
    .find((request) => request.url.pathname.endsWith(`/workflows/${workflowId}/used_by`) && matches(request.url))
}

/** Wait for the hook to issue a request for `workflowId`, then answer it. */
async function respondUsedBy(workflowId: string, body: unknown, matches?: (url: URL) => boolean) {
  const request = await waitFor(() => {
    const found = pendingUsedByRequest(workflowId, matches)
    expect(found).toBeDefined()
    return found!
  })
  act(() => request.respondJson(body))
}

async function expectUsedByRequestPending(workflowId: string, matches?: (url: URL) => boolean) {
  await waitFor(() => expect(pendingUsedByRequest(workflowId, matches)).toBeDefined())
}

const isTriggerFiltered = (url: URL) => url.searchParams.has('trigger_node_ids')
const isUnfiltered = (url: URL) => !url.searchParams.has('trigger_node_ids')

let queryClient: QueryClient

function withClient(ui: ReactElement) {
  return <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
}

function renderWithClient(ui: ReactElement) {
  const view = render(withClient(ui))
  return { ...view, rerenderWithClient: (next: ReactElement) => view.rerender(withClient(next)) }
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  queryClient.clear()
  network.reset()
})

describe('useWorkflowUsedBy: keepPreviousData is opt-in (real query layer)', () => {
  it('reports isLoading and zero counts for the new workflow by default, instead of the previous workflow data', async () => {
    const { result, rerender } = renderHook(({ id }) => useWorkflowUsedBy(id), {
      initialProps: { id: WORKFLOW_A },
      wrapper: ({ children }) => withClient(<>{children}</>),
    })
    await respondUsedBy(WORKFLOW_A, usedByBody(2))
    await waitFor(() => expect(result.current.totalCount).toBe(2))

    rerender({ id: WORKFLOW_B })

    await expectUsedByRequestPending(WORKFLOW_B)
    expect(result.current.isLoading).toBe(true)
    expect(result.current.totalCount).toBe(0)
    expect(result.current.visibleCount).toBe(0)

    await respondUsedBy(WORKFLOW_B, usedByBody(5))
    await waitFor(() => expect(result.current.totalCount).toBe(5))
    expect(result.current.isLoading).toBe(false)
  })

  it('keeps the previous data (isLoading stays false, only isFetching) when a caller explicitly opts in', async () => {
    const { result, rerender } = renderHook(({ id }) => useWorkflowUsedBy(id, { keepPreviousData: true }), {
      initialProps: { id: WORKFLOW_A },
      wrapper: ({ children }) => withClient(<>{children}</>),
    })
    await respondUsedBy(WORKFLOW_A, usedByBody(2))
    await waitFor(() => expect(result.current.totalCount).toBe(2))

    rerender({ id: WORKFLOW_B })

    await expectUsedByRequestPending(WORKFLOW_B)
    expect(result.current.isFetching).toBe(true)
    // This is exactly the behaviour dialogs must not inherit: loading is false while B is unresolved.
    expect(result.current.isLoading).toBe(false)
    expect(result.current.totalCount).toBe(2)
  })
})

describe('WorkflowDeleteDialog: dependency lookup for a changed workflow (real query layer)', () => {
  function deleteDialog(workflowId: string) {
    return (
      <WorkflowDeleteDialog
        isOpen
        workflowName={`Workflow ${workflowId}`}
        workflowId={workflowId}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />
    )
  }

  const deleteButton = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete workflow' })

  async function acknowledge(user: ReturnType<typeof userEvent.setup>) {
    const checkbox = within(screen.getByRole('dialog')).getByRole('checkbox', { name: ACK_LABEL })
    if (!(checkbox as HTMLInputElement).checked) await user.click(checkbox)
  }

  it('keeps Delete disabled while the lookup is in flight, then shows the first workflow impact', async () => {
    const user = userEvent.setup()
    renderWithClient(deleteDialog(WORKFLOW_A))
    await acknowledge(user)

    await expectUsedByRequestPending(WORKFLOW_A)
    expect(deleteButton()).toBeDisabled()

    await respondUsedBy(WORKFLOW_A, usedByBody(2))
    expect(await screen.findByText(/used as a sub-workflow by 2 published workflows/)).toBeInTheDocument()
    expect(deleteButton()).toBeEnabled()
  })

  it('does not reuse the previous workflow impact or enable Delete while the next workflow lookup is pending', async () => {
    const user = userEvent.setup()
    const { rerenderWithClient } = renderWithClient(deleteDialog(WORKFLOW_A))
    await respondUsedBy(WORKFLOW_A, usedByBody(2))
    expect(await screen.findByText(/used as a sub-workflow by 2 published workflows/)).toBeInTheDocument()
    await acknowledge(user)
    expect(deleteButton()).toBeEnabled()

    // The dialog stays mounted while the workflow it is about changes.
    rerenderWithClient(deleteDialog(WORKFLOW_B))
    await expectUsedByRequestPending(WORKFLOW_B)
    // Re-acknowledge if the dialog reset it, so the only thing that can keep Delete disabled is the lookup.
    await acknowledge(user)

    expect(deleteButton()).toBeDisabled()
    expect(screen.queryByText(/used as a sub-workflow by 2 published workflows/)).not.toBeInTheDocument()

    await respondUsedBy(WORKFLOW_B, usedByBody(5))
    expect(await screen.findByText(/used as a sub-workflow by 5 published workflows/)).toBeInTheDocument()
    await waitFor(() => expect(deleteButton()).toBeEnabled())
  })
})

describe('PublishWorkflowDialog: dependency impact for a changed workflow (real query layer)', () => {
  function publishDialog(workflowId: string, removedTriggerNodeIds?: string[]) {
    return (
      <PublishWorkflowDialog
        isOpen
        isPublishing={false}
        onClose={vi.fn()}
        onPublish={vi.fn()}
        workflowId={workflowId}
        removedTriggerNodeIds={removedTriggerNodeIds}
      />
    )
  }

  const publishButton = () => screen.getByRole('button', { name: 'Publish workflow' })

  it('blocks Publish while the new workflow impact lookups run, and unblocks when both resolve', async () => {
    const { rerenderWithClient } = renderWithClient(publishDialog(WORKFLOW_A, ['trigger-1']))
    await respondUsedBy(WORKFLOW_A, usedByBody(3), isUnfiltered)
    await respondUsedBy(WORKFLOW_A, usedByBody(1), isTriggerFiltered)
    expect(await screen.findByText(/will affect 1 of 3 published workflows/)).toBeInTheDocument()
    await waitFor(() => expect(publishButton()).toBeEnabled())

    rerenderWithClient(publishDialog(WORKFLOW_B, ['trigger-1']))
    await expectUsedByRequestPending(WORKFLOW_B, isUnfiltered)
    await expectUsedByRequestPending(WORKFLOW_B, isTriggerFiltered)

    expect(publishButton()).toBeDisabled()
    expect(screen.queryByText(/will affect 1 of 3 published workflows/)).not.toBeInTheDocument()
    expect(screen.getByText('Checking dependency impact…')).toBeInTheDocument()

    await respondUsedBy(WORKFLOW_B, usedByBody(4), isUnfiltered)
    // One lookup resolved, the other still pending: still blocked.
    expect(publishButton()).toBeDisabled()
    await respondUsedBy(WORKFLOW_B, usedByBody(2), isTriggerFiltered)
    expect(await screen.findByText(/will affect 2 of 4 published workflows/)).toBeInTheDocument()
    await waitFor(() => expect(publishButton()).toBeEnabled())
  })

  it('blocks Publish while the affected-parent lookup reruns because the removed trigger set changed', async () => {
    const { rerenderWithClient } = renderWithClient(publishDialog(WORKFLOW_A, ['trigger-1']))
    await respondUsedBy(WORKFLOW_A, usedByBody(3), isUnfiltered)
    await respondUsedBy(WORKFLOW_A, usedByBody(1), isTriggerFiltered)
    await waitFor(() => expect(publishButton()).toBeEnabled())

    rerenderWithClient(publishDialog(WORKFLOW_A, ['trigger-1', 'trigger-2']))
    await expectUsedByRequestPending(WORKFLOW_A, isTriggerFiltered)

    expect(publishButton()).toBeDisabled()
    expect(screen.queryByText(/will affect 1 of 3 published workflows/)).not.toBeInTheDocument()

    await respondUsedBy(WORKFLOW_A, usedByBody(2), isTriggerFiltered)
    expect(await screen.findByText(/will affect 2 of 3 published workflows/)).toBeInTheDocument()
    await waitFor(() => expect(publishButton()).toBeEnabled())
  })

  it('does not show the previous workflow used-by notice while the next workflow lookup is pending', async () => {
    const { rerenderWithClient } = renderWithClient(publishDialog(WORKFLOW_A))
    await respondUsedBy(WORKFLOW_A, usedByBody(3))
    expect(await screen.findByText(/3 published workflows use this workflow as a sub-workflow/)).toBeInTheDocument()

    rerenderWithClient(publishDialog(WORKFLOW_B))
    await expectUsedByRequestPending(WORKFLOW_B)
    expect(screen.queryByText(/3 published workflows use this workflow as a sub-workflow/)).not.toBeInTheDocument()

    await respondUsedBy(WORKFLOW_B, usedByBody(1))
    expect(await screen.findByText(/1 published workflow uses this workflow as a sub-workflow/)).toBeInTheDocument()
  })
})

describe('WorkflowReferencedByBadge: count for a changed workflow (real query layer)', () => {
  it('drops the previous workflow count while the next workflow lookup is pending', async () => {
    const { rerenderWithClient } = renderWithClient(<WorkflowReferencedByBadge workflowId={WORKFLOW_A} />)
    await respondUsedBy(WORKFLOW_A, usedByBody(2))
    expect(await screen.findByText('Used by 2')).toBeInTheDocument()

    rerenderWithClient(<WorkflowReferencedByBadge workflowId={WORKFLOW_B} />)
    await expectUsedByRequestPending(WORKFLOW_B)
    expect(screen.queryByText('Used by 2')).not.toBeInTheDocument()

    await respondUsedBy(WORKFLOW_B, usedByBody(7))
    expect(await screen.findByText('Used by 7')).toBeInTheDocument()
  })
})
