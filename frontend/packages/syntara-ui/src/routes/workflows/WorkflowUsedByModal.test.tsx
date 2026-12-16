import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { DateCell } from '../../components/table/DateCell'

import { useWorkflowUsedBy } from './useWorkflowUsedBy'
import { WorkflowUsedByModal } from './WorkflowUsedByModal'

vi.mock('./useWorkflowUsedBy', () => ({ useWorkflowUsedBy: vi.fn() }))

// Render PaginationFooter as a lightweight stand-in so the cursor-based pager's inputs
// (the visible total, hasNext, and next/prev wiring) can be asserted without depending on
// PatternFly's internal markup. The real footer has its own unit + a11y tests.
vi.mock('../../components/table/PaginationFooter', () => ({
  PaginationFooter: (props: {
    total?: number | null
    hasNext: boolean
    page: number
    perPage: number
    onNext: () => void
    onPrev: () => void
    onPerPageChange: (n: number) => void
  }) => (
    <div
      data-testid="pagination-footer"
      data-total={String(props.total)}
      data-has-next={String(props.hasNext)}
      data-page={String(props.page)}
      data-per-page={String(props.perPage)}
    >
      <button type="button" onClick={props.onPrev}>
        mock-prev
      </button>
      <button type="button" onClick={props.onNext}>
        mock-next
      </button>
      <button type="button" onClick={() => props.onPerPageChange(25)}>
        mock-perpage
      </button>
    </div>
  ),
}))

const mockedUseWorkflowUsedBy = vi.mocked(useWorkflowUsedBy)

function usedBy(overrides: Partial<ReturnType<typeof useWorkflowUsedBy>> = {}): ReturnType<typeof useWorkflowUsedBy> {
  return {
    totalCount: 0,
    visibleCount: 0,
    referencingParents: [],
    next: null,
    prev: null,
    isLoading: false,
    isFetching: false,
    isError: false,
    ...overrides,
  }
}

/** Minimal published-parent row; published_version_* fields default to undefined (overridable). */
function parent(over: Record<string, unknown>): never {
  return { id: 'p', name: 'Parent', ...over } as never
}

function hrefs(): string[] {
  return screen.getAllByRole('link').map((a) => a.getAttribute('href') ?? '')
}

describe('WorkflowUsedByModal', () => {
  it('renders referencing parents as a table with a workflow link to the builder', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 2,
        visibleCount: 2,
        referencingParents: [
          parent({ id: 'p1', name: 'Parent One', published_version_number: 1 }),
          parent({ id: 'p2', name: 'Parent Two', published_version_number: 2 }),
        ],
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByRole('columnheader', { name: 'Workflow' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Published version' })).toBeInTheDocument()
    expect(screen.getByText('Parent One')).toBeInTheDocument()
    expect(hrefs()).toContain('/workflow-builder/p1')
    // A compact page size is requested from the backend (cursor pagination, not client slicing).
    expect(mockedUseWorkflowUsedBy).toHaveBeenCalledWith('wf-1', expect.objectContaining({ limit: 10 }))
  })

  it('shows the saved published version name when present', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 1,
        visibleCount: 1,
        referencingParents: [
          parent({ id: 'p1', name: 'Parent One', published_version_number: 7, published_version_name: 'Release 24.2' }),
        ],
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByText('Release 24.2')).toBeInTheDocument()
    // The version cell links to the exact published version.
    expect(hrefs()).toContain('/workflow-builder/p1?version=7')
  })

  it('falls back to the publication date/time when the version has no name, linking to that exact version', () => {
    const publishedAt = '2026-01-15T10:30:00Z'
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 1,
        visibleCount: 1,
        referencingParents: [
          parent({
            id: 'p1',
            name: 'Parent One',
            published_version_number: 5,
            published_version_published_at: publishedAt,
          }),
        ],
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    // Rendered through PatternFly's Timestamp (a <time> element), not the plain-string formatter and
    // not the "Version N" fallback. The modal portals to document.body, so query the document rather
    // than the render container.
    const timeEl = screen.getByText(/2026/)
    expect(timeEl.tagName).toBe('TIME')
    // It carries the actual publication instant, not just any date.
    expect(timeEl).toHaveAttribute('datetime', new Date(publishedAt).toISOString())
    expect(timeEl).toHaveTextContent(/2026/)
    expect(screen.queryByText('Version 5')).not.toBeInTheDocument()
    expect(hrefs()).toContain('/workflow-builder/p1?version=5')

    // The visible text matches the repository's shared date display (DateCell), so this column cannot
    // drift from other tables' locale/format behaviour.
    const view = render(<DateCell dateString={publishedAt} />)
    expect(timeEl.textContent).toBe(within(view.container).getByText(/2026/).textContent)
  })

  it('prefers the published version name over the publication timestamp when both are present', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 1,
        visibleCount: 1,
        referencingParents: [
          parent({
            id: 'p1',
            name: 'Parent One',
            published_version_number: 3,
            published_version_name: 'Release 3',
            published_version_published_at: '2026-01-15T10:30:00Z',
          }),
        ],
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByText('Release 3')).toBeInTheDocument()
    expect(screen.queryByText(/\d{4}/)).not.toBeInTheDocument()
  })

  it.each([
    ['an unparseable string', 'not-a-date'],
    ['an empty string', ''],
    ['null', null],
  ])('falls back to "Version N", with no broken date, when the publication timestamp is %s', (_label, publishedAt) => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 1,
        visibleCount: 1,
        referencingParents: [
          parent({
            id: 'p1',
            name: 'Parent One',
            published_version_number: 5,
            published_version_published_at: publishedAt,
          }),
        ],
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByText('Version 5')).toBeInTheDocument()
    expect(screen.queryByText(/\d{4}/)).not.toBeInTheDocument()
    expect(screen.queryByText('Invalid Date')).not.toBeInTheDocument()
    expect(hrefs()).toContain('/workflow-builder/p1?version=5')
  })

  it('shows a plain dash, not a version link, when there is no name, timestamp or version number', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 1,
        visibleCount: 1,
        referencingParents: [parent({ id: 'p1', name: 'Parent One' })],
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByText('-')).toBeInTheDocument()
    expect(screen.queryByText(/\d{4}/)).not.toBeInTheDocument()
    // Only the workflow link remains; there is no exact-version link to point at.
    expect(hrefs()).toEqual(['/workflow-builder/p1'])
  })

  it('falls back to "Version N" when neither name nor publication timestamp is available', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 1,
        visibleCount: 1,
        referencingParents: [parent({ id: 'p1', name: 'Parent One', published_version_number: 4 })],
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByText('Version 4')).toBeInTheDocument()
    expect(hrefs()).toContain('/workflow-builder/p1?version=4')
  })

  it('uses the unfiltered global count in the summary but the permission-filtered count as the pagination total', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 35,
        visibleCount: 20,
        referencingParents: [parent({ id: 'p1', name: 'Parent One', published_version_number: 1 })],
        next: 'cursor-2',
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    // Summary states the true cross-project impact, with the permission disclosure in the same line.
    expect(
      screen.getByText(
        /35 published workflows use this workflow as a sub-workflow\. Only workflows you have permission to view are listed\./
      )
    ).toBeInTheDocument()
    // Pagination total is the visible count, not the global count.
    expect(screen.getByTestId('pagination-footer')).toHaveAttribute('data-total', '20')
  })

  it('shows no table and an explanatory message when the global count is non-zero but nothing is visible', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(usedBy({ totalCount: 35, visibleCount: 0, referencingParents: [] }))

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByText(/35 published workflows use this workflow as a sub-workflow/)).toBeInTheDocument()
    expect(screen.getByText('No workflows you can access use this workflow.')).toBeInTheDocument()
    expect(screen.queryByRole('grid')).not.toBeInTheDocument()
  })

  it('advances the cursor when paging forward', async () => {
    const user = userEvent.setup()
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 30,
        visibleCount: 30,
        referencingParents: [parent({ id: 'p1', name: 'P1', published_version_number: 1 })],
        next: 'cursor-2',
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByTestId('pagination-footer')).toHaveAttribute('data-has-next', 'true')
    await user.click(screen.getByRole('button', { name: 'mock-next' }))
    expect(mockedUseWorkflowUsedBy).toHaveBeenLastCalledWith('wf-1', expect.objectContaining({ cursor: 'cursor-2' }))
  })

  it('keeps the table and pager mounted and shows a loading spinner in the rows while fetching', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 30,
        visibleCount: 30,
        referencingParents: [parent({ id: 'p1', name: 'P1', published_version_number: 1 })],
        next: 'cursor-2',
        isFetching: true,
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    // The header and pager stay mounted (so keyboard focus on the pager is preserved) ...
    expect(screen.getByRole('columnheader', { name: 'Workflow' })).toBeInTheDocument()
    expect(screen.getByTestId('pagination-footer')).toBeInTheDocument()
    // ... and the rows area shows a loading spinner instead of the (stale) data row.
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    expect(screen.queryByText('P1')).not.toBeInTheDocument()
  })

  it('ignores pager clicks while a page is fetching, so a rapid double-click cannot desync the page label', async () => {
    const user = userEvent.setup()
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 30,
        visibleCount: 30,
        referencingParents: [parent({ id: 'p1', name: 'P1', published_version_number: 1 })],
        next: 'cursor-2',
        isFetching: true,
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    const pageBefore = screen.getByTestId('pagination-footer').getAttribute('data-page')

    // Rapidly click Next twice before the in-flight page resolves.
    await user.click(screen.getByRole('button', { name: 'mock-next' }))
    await user.click(screen.getByRole('button', { name: 'mock-next' }))

    // Clicks are no-ops while fetching: no new cursor was requested and the page label did not move,
    // so the rows and the "page N" label cannot drift out of sync.
    expect(mockedUseWorkflowUsedBy).not.toHaveBeenCalledWith('wf-1', expect.objectContaining({ cursor: 'cursor-2' }))
    expect(screen.getByTestId('pagination-footer')).toHaveAttribute('data-page', pageBefore)
  })

  it('pages backward via the previous cursor', async () => {
    const user = userEvent.setup()
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 30,
        visibleCount: 30,
        referencingParents: [parent({ id: 'p1', name: 'P1', published_version_number: 2 })],
        prev: 'cursor-0',
        next: 'cursor-2',
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    await user.click(screen.getByRole('button', { name: 'mock-prev' }))
    expect(mockedUseWorkflowUsedBy).toHaveBeenLastCalledWith('wf-1', expect.objectContaining({ cursor: 'cursor-0' }))
  })

  it('changing the page size resets to the first page and requests the new limit', async () => {
    const user = userEvent.setup()
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 30,
        visibleCount: 30,
        referencingParents: [parent({ id: 'p1', name: 'P1', published_version_number: 1 })],
        next: 'cursor-2',
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    await user.click(screen.getByRole('button', { name: 'mock-perpage' }))
    // New page size requested, and the cursor is cleared (back to the first page).
    expect(mockedUseWorkflowUsedBy).toHaveBeenLastCalledWith(
      'wf-1',
      expect.objectContaining({ limit: 25, cursor: undefined })
    )
  })

  it('closing the modal resets paging and calls onClose', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 2,
        visibleCount: 2,
        referencingParents: [parent({ id: 'p1', name: 'P1', published_version_number: 1 })],
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={onClose} workflowId="wf-1" />)

    // PatternFly's modal also renders an X with aria-label "Close"; click the footer button.
    const closeButtons = screen.getAllByRole('button', { name: /close/i })
    await user.click(closeButtons[closeButtons.length - 1])
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows a plain dash when a parent has no published version number, name, or timestamp', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 1,
        visibleCount: 1,
        referencingParents: [parent({ id: 'p1', name: 'Parent One' })],
      })
    )

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByText('-')).toBeInTheDocument()
    // With no version number there is no exact-version link, only the workflow link.
    expect(hrefs()).toEqual(['/workflow-builder/p1'])
  })

  it('shows an error message when the lookup fails', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(usedBy({ isError: true }))

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.getByText(/Unable to load the list of workflows/)).toBeInTheDocument()
  })

  it('does not show a zero count while loading', () => {
    mockedUseWorkflowUsedBy.mockReturnValue(usedBy({ isLoading: true }))

    render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(screen.queryByText(/use this workflow as a sub-workflow/)).not.toBeInTheDocument()
  })

  it('has no detectable accessibility violations', async () => {
    mockedUseWorkflowUsedBy.mockReturnValue(
      usedBy({
        totalCount: 2,
        visibleCount: 2,
        referencingParents: [
          parent({ id: 'p1', name: 'Parent One', published_version_number: 1, published_version_name: 'v1' }),
          parent({ id: 'p2', name: 'Parent Two', published_version_number: 2 }),
        ],
      })
    )

    const { baseElement } = render(<WorkflowUsedByModal isOpen onClose={vi.fn()} workflowId="wf-1" />)

    expect(await axe(baseElement)).toHaveNoViolations()
  })
})
