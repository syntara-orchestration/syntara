import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { useWorkflowUsedBy } from './useWorkflowUsedBy'
import { WorkflowDeleteDialog } from './WorkflowDeleteDialog'

vi.mock('./useWorkflowUsedBy', () => ({
  useWorkflowUsedBy: vi.fn(() => ({
    totalCount: 0,
    visibleCount: 0,
    referencingParents: [],
    next: null,
    prev: null,
    isLoading: false,
    isFetching: false,
    isError: false,
  })),
}))

const testQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

function renderWithClient(ui: ReactElement) {
  return render(<QueryClientProvider client={testQueryClient}>{ui}</QueryClientProvider>)
}

describe('WorkflowDeleteDialog', () => {
  it('has no accessibility violations when open', async () => {
    const { baseElement } = renderWithClient(
      <WorkflowDeleteDialog isOpen workflowName="Deploy app" onClose={vi.fn()} onConfirm={vi.fn()} />
    )
    expect(await axe(baseElement)).toHaveNoViolations()
  })

  it('renders workflow name and simplified delete copy', () => {
    renderWithClient(<WorkflowDeleteDialog isOpen workflowName="Deploy app" onClose={vi.fn()} onConfirm={vi.fn()} />)
    expect(screen.getByText('Delete workflow?')).toBeInTheDocument()
    expect(screen.getByText('Deploy app')).toBeInTheDocument()
    expect(
      screen.getByText(
        /will be deleted and any in-progress runs will stop immediately\. Its run history will also be permanently deleted\. This action cannot be undone\./
      )
    ).toBeInTheDocument()
  })

  it('keeps Delete disabled until acknowledgement is checked, then calls onConfirm', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    const onClose = vi.fn()
    renderWithClient(<WorkflowDeleteDialog isOpen workflowName="Deploy app" onClose={onClose} onConfirm={onConfirm} />)

    const dialog = screen.getByRole('dialog')
    const deleteButton = within(dialog).getByRole('button', { name: 'Delete workflow' })
    expect(deleteButton).toBeDisabled()

    await user.click(within(dialog).getByRole('checkbox', { name: /I understand this workflow will be deleted/ }))

    expect(deleteButton).toBeEnabled()
    await user.click(deleteButton)

    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('shows the affected count when the workflow is used as a sub-workflow', () => {
    vi.mocked(useWorkflowUsedBy).mockReturnValue({
      totalCount: 2,
      visibleCount: 2,
      referencingParents: [{ id: 'hidden-parent', name: 'Hidden parent name' }] as never,
      next: null,
      prev: null,
      isLoading: false,
      isFetching: false,
      isError: false,
    })

    renderWithClient(
      <WorkflowDeleteDialog isOpen workflowName="Deploy app" workflowId="wf-1" onClose={vi.fn()} onConfirm={vi.fn()} />
    )

    expect(screen.getByText(/used as a sub-workflow by/)).toBeInTheDocument()
    expect(screen.getByText('2')).toBeInTheDocument()
    expect(screen.queryByText('Hidden parent name')).not.toBeInTheDocument()
  })

  it('disables delete while dependency information is still loading', () => {
    vi.mocked(useWorkflowUsedBy).mockReturnValue({
      totalCount: 0,
      visibleCount: 0,
      referencingParents: [],
      next: null,
      prev: null,
      isLoading: true,
      isFetching: false,
      isError: false,
    })

    renderWithClient(
      <WorkflowDeleteDialog isOpen workflowName="Deploy app" workflowId="wf-1" onClose={vi.fn()} onConfirm={vi.fn()} />
    )

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('button', { name: 'Delete workflow' })).toBeDisabled()
  })
})
