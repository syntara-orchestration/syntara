import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { axe } from 'vitest-axe'

import { executionsClient } from '../../client'
import { useCanI } from '../../hooks/useCanI'

import {
  ExecutionDetailHeaderToolbar,
  ExecutionDetailParentRunLink,
  ExecutionDetailTitleRowAddons,
} from './ExecutionDetailPageHeaderParts'
import {
  executionDetailHasTitleRowExtras,
  executionDetailPageHeading,
  executionHasParentRun,
} from './executionDetailPageHeaderTitle'

vi.mock('../../hooks/useCanI', () => ({
  useCanI: vi.fn(() => ({ allowed: true, isChecking: false, isError: false })),
}))

vi.mock('../../components/SynLink', () => ({
  SynLink: ({ to, variant, children }: { to: string; variant?: string; children: ReactNode }) => (
    <a href={to} data-variant={variant}>
      {children}
    </a>
  ),
}))

vi.mock('../../client', () => ({
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
  executionsClient: {
    useMutation: vi.fn(() => ({
      mutate: vi.fn(),
      isPending: false,
    })),
    useQuery: vi.fn(() => ({
      data: null,
      isPending: false,
      isError: false,
    })),
  },
  workflowClient: {
    useQuery: vi.fn(() => ({
      data: null,
      isLoading: false,
      error: null,
    })),
  },
}))

vi.mock('../../providers/alerts/AlertContext', () => ({
  useAlerts: () => ({
    showSuccess: vi.fn(),
    showError: vi.fn(),
  }),
}))

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    Link: ({ to, children, ...rest }: { to: string; children?: ReactNode } & Record<string, unknown>) => (
      <a href={to} {...rest}>
        {children}
      </a>
    ),
    useNavigate: () => vi.fn(),
  }
})

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('executionDetailPageHeaderTitle', () => {
  it('derives heading from workflow metadata when present', () => {
    const execution = {
      workflow_definition: { metadata: { name: 'My workflow' } },
    } as unknown as Parameters<typeof executionDetailPageHeading>[0]
    expect(executionDetailPageHeading(execution, 'exec-id')).toBe('My workflow')
  })

  it('falls back to top-level name when metadata.name is missing', () => {
    const execution = {
      workflow_definition: { name: 'Top-level name' },
    } as unknown as Parameters<typeof executionDetailPageHeading>[0]
    expect(executionDetailPageHeading(execution, 'exec-id')).toBe('Top-level name')
  })

  it('falls back to execution id prefix when metadata missing', () => {
    expect(executionDetailPageHeading(undefined, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).toBe('Execution aaaaaaaa...')
  })

  it('detects when title row extras should render', () => {
    expect(executionDetailHasTitleRowExtras(undefined)).toBe(false)
  })

  it('detects when an execution has a parent run', () => {
    expect(executionHasParentRun(undefined)).toBe(false)
    expect(executionHasParentRun({} as never)).toBe(false)
    expect(executionHasParentRun({ execution_metadata: { parent_execution_id: 'exec-parent-001' } } as never)).toBe(
      true
    )
  })
})

describe('ExecutionDetailPageHeaderParts', () => {
  it('renders no addon labels when execution has no status or created time', () => {
    render(<ExecutionDetailTitleRowAddons execution={undefined} />)
    expect(screen.queryByText(/Viewing run/i)).not.toBeInTheDocument()
  })

  it('has no accessibility violations for title row addons with status', async () => {
    const execution = {
      status: 'running' as const,
      created_at: '2024-01-01T00:00:00.000Z',
    } as never
    const { container } = render(<ExecutionDetailTitleRowAddons execution={execution} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations for header toolbar', async () => {
    const queryClient = new QueryClient()
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-123"
          execution={undefined}
        />
      </QueryClientProvider>
    )
    expect(screen.queryByRole('link', { name: 'Back to editor' })).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('keeps non-retry actions visible while retry mode is active', () => {
    const queryClient = new QueryClient()
    const execution = {
      id: 'exec-123',
      workflow_id: 'wf-1',
      workflow_version_id: 'wfv-1',
      project_id: 'proj-1',
      status: 'failed',
    } as never
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-123"
          execution={execution}
          isRetryMode
          onRetryFromFailureClick={() => {}}
        />
      </QueryClientProvider>
    )

    expect(screen.getByRole('button', { name: 'Copy to editor' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to editor' })).toHaveAttribute('href', '/workflow-builder/wf-456')
    expect(screen.getByRole('link', { name: 'Back to editor' })).toHaveAttribute('data-variant', 'primary')
    expect(screen.getByRole('button', { name: 'Run history' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry run' })).not.toBeInTheDocument()
  })

  it('uses the secondary Back to editor link when the form prompt strip is visible', () => {
    const queryClient = new QueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-123"
          execution={undefined}
        />
      </QueryClientProvider>
    )

    expect(screen.getByRole('link', { name: 'Back to editor' })).toHaveAttribute('data-variant', 'secondary')
  })

  it('keeps the cancel action visible while retry mode is active', () => {
    const queryClient = new QueryClient()
    const execution = {
      id: 'exec-123',
      workflow_id: 'wf-1',
      workflow_version_id: 'wfv-1',
      project_id: 'proj-1',
      status: 'running',
    } as never
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable
          executionId="exec-123"
          execution={execution}
          isRetryMode
        />
      </QueryClientProvider>
    )

    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeInTheDocument()
  })

  it('renders cancel button when execution is cancellable', () => {
    const queryClient = new QueryClient()
    const execution = {
      id: 'exec-123',
      workflow_id: 'wf-1',
      workflow_version_id: 'wfv-1',
      project_id: 'proj-1',
      status: 'running' as const,
    } as never
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={true}
          executionId="exec-123"
          execution={execution}
        />
      </QueryClientProvider>
    )
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeInTheDocument()
  })

  it('does not render cancel button when execution is undefined even if isCancellable', () => {
    const queryClient = new QueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={true}
          executionId="exec-123"
          execution={undefined}
        />
      </QueryClientProvider>
    )
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument()
  })

  it('does not render cancel button when execution is not cancellable', () => {
    const queryClient = new QueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-123"
          execution={undefined}
        />
      </QueryClientProvider>
    )
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument()
  })

  it('renders status label when execution has status', () => {
    const execution = {
      status: 'running' as const,
    } as never
    render(<ExecutionDetailTitleRowAddons execution={execution} />)
    expect(screen.getByText('Running')).toBeInTheDocument()
  })

  it('renders viewing run label when execution has created_at', () => {
    const execution = {
      created_at: '2024-01-15T10:30:00.000Z',
    } as never
    render(<ExecutionDetailTitleRowAddons execution={execution} />)
    expect(screen.getByText(/Viewing run:/)).toBeInTheDocument()
  })

  it('renders a View parent run link when the execution has a parent', () => {
    const execution = {
      status: 'completed' as const,
      execution_metadata: { parent_execution_id: 'exec-parent-001' },
    } as never
    render(<ExecutionDetailParentRunLink execution={execution} />)
    expect(screen.getByTestId('view-parent-run')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'View parent run' })).toBeInTheDocument()
  })

  it('includes the parent workflow name when it resolves', () => {
    vi.mocked(executionsClient.useQuery).mockReturnValueOnce({
      data: { workflow_name: 'Parent Flow' },
      isLoading: false,
      isError: false,
    })
    const execution = {
      status: 'completed' as const,
      execution_metadata: { parent_execution_id: 'exec-parent-001' },
    } as never
    render(<ExecutionDetailParentRunLink execution={execution} />)
    expect(screen.getByRole('link', { name: 'View parent run: Parent Flow' })).toBeInTheDocument()
  })

  it('does not render a View parent run link for a top-level execution', () => {
    const execution = {
      status: 'completed' as const,
    } as never
    render(<ExecutionDetailParentRunLink execution={execution} />)
    expect(screen.queryByTestId('view-parent-run')).not.toBeInTheDocument()
  })

  it('renders approval action buttons when showApprovalActionStrip is true', () => {
    const queryClient = new QueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={true}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-123"
          execution={undefined}
        />
      </QueryClientProvider>
    )
    expect(screen.getByRole('button', { name: /Review/i })).toBeInTheDocument()
  })

  it('renders cancel and approval buttons together when both applicable', () => {
    const queryClient = new QueryClient()
    const execution = {
      id: 'exec-123',
      workflow_id: 'wf-1',
      workflow_version_id: 'wfv-1',
      project_id: 'proj-1',
      status: 'running' as const,
    } as never
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={true}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={true}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={true}
          executionId="exec-123"
          execution={execution}
        />
      </QueryClientProvider>
    )
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Review/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to editor' })).toHaveAttribute('href', '/workflow-builder/wf-456')
    expect(screen.getByRole('link', { name: 'Back to editor' })).toHaveAttribute('data-variant', 'secondary')
  })

  it('renders copy to editor button', () => {
    const queryClient = new QueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-123"
          execution={undefined}
        />
      </QueryClientProvider>
    )
    expect(screen.getByRole('button', { name: 'Copy to editor' })).toBeInTheDocument()
  })

  it('calls onCopyToEditor when copy to editor button is clicked', async () => {
    const queryClient = new QueryClient()
    const onCopyToEditor = vi.fn()
    const user = (await import('@testing-library/user-event')).default.setup()
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={onCopyToEditor}
          isCancellable={false}
          executionId="exec-123"
          execution={undefined}
        />
      </QueryClientProvider>
    )
    await user.click(screen.getByRole('button', { name: 'Copy to editor' }))
    expect(onCopyToEditor).toHaveBeenCalledOnce()
  })

  it('passes resourceProject to useCanI for cancel and retry buttons', () => {
    const queryClient = new QueryClient()
    const execution = {
      id: 'exec-scoped',
      workflow_id: 'wf-1',
      workflow_version_id: 'wfv-1',
      project_id: 'proj-42',
      status: 'failed' as const,
      mode: 'standard',
    } as never
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-scoped"
          execution={execution}
        />
      </QueryClientProvider>
    )

    expect(useCanI).toHaveBeenCalledWith('run', 'execution', { resourceProject: 'proj-42' })
  })

  it('groups both retry actions in a dropdown for a failed execution', async () => {
    const queryClient = new QueryClient()
    const user = userEvent.setup()
    const execution = {
      id: 'exec-terminal',
      workflow_id: 'wf-1',
      workflow_version_id: 'wfv-1',
      project_id: 'proj-1',
      status: 'failed' as const,
      mode: 'standard',
    } as never
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-terminal"
          execution={execution}
        />
      </QueryClientProvider>
    )
    const retryToggle = screen.getByRole('button', { name: 'Retry run' })
    expect(retryToggle).toBeInTheDocument()

    await user.click(retryToggle)

    expect(screen.getByRole('menuitem', { name: 'Retry run' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Retry run from failure' })).toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: 'Retry run' }))

    expect(screen.getByText('Retry run?')).toBeInTheDocument()
  })

  it.each([
    ['failed' as const, true],
    ['completed_with_errors' as const, true],
    ['cancelled' as const, false],
    ['completed' as const, false],
    ['running' as const, false],
  ])('shows retry from failure for %s: %s', async (status, expected) => {
    const queryClient = new QueryClient()
    const user = userEvent.setup()
    const execution = {
      id: 'exec-status',
      workflow_id: 'wf-1',
      workflow_version_id: 'wfv-1',
      project_id: 'proj-1',
      status,
      mode: 'standard',
    } as never
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-status"
          execution={execution}
        />
      </QueryClientProvider>
    )
    if (status === 'running') {
      expect(screen.queryByRole('button', { name: 'Retry run' })).not.toBeInTheDocument()
    } else {
      const retryToggle = screen.getByRole('button', { name: 'Retry run' })
      await user.click(retryToggle)
      if (expected) {
        expect(screen.getByRole('menuitem', { name: 'Retry run from failure' })).toBeInTheDocument()
      } else {
        expect(screen.queryByRole('menuitem', { name: 'Retry run from failure' })).not.toBeInTheDocument()
        expect(screen.getByText('Retry run?')).toBeInTheDocument()
      }
    }
  })

  it('does not render retry from failure for a failed test execution', () => {
    const queryClient = new QueryClient()
    const execution = {
      id: 'exec-test',
      workflow_id: 'wf-1',
      workflow_version_id: 'wfv-1',
      project_id: 'proj-1',
      status: 'failed' as const,
      mode: 'test',
    } as never
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={false}
          executionId="exec-test"
          execution={execution}
        />
      </QueryClientProvider>
    )
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('retry-from-failure-button')).not.toBeInTheDocument()
  })

  it('does not render retry button for running execution', () => {
    const queryClient = new QueryClient()
    const execution = {
      id: 'exec-running',
      workflow_id: 'wf-1',
      workflow_version_id: 'wfv-1',
      project_id: 'proj-1',
      status: 'running' as const,
      mode: 'standard',
    } as never
    render(
      <QueryClientProvider client={queryClient}>
        <ExecutionDetailHeaderToolbar
          showApprovalActionStrip={false}
          isApprovalLoading={false}
          onReviewClick={() => {}}
          showFormPromptActionStrip={false}
          isFormPromptLoading={false}
          onRespondClick={() => {}}
          historyCardOpen={false}
          onToggleHistory={() => {}}
          editorTo="/workflow-builder/wf-456"
          onCopyToEditor={() => {}}
          isCancellable={true}
          executionId="exec-running"
          execution={execution}
        />
      </QueryClientProvider>
    )
    expect(screen.queryByRole('button', { name: 'Retry run' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('renders both status and viewing run label when execution has both', () => {
    const execution = {
      status: 'completed' as const,
      created_at: '2024-01-15T10:30:00.000Z',
    } as never
    render(<ExecutionDetailTitleRowAddons execution={execution} />)
    expect(screen.getByText('Completed')).toBeInTheDocument()
    expect(screen.getByText(/Viewing run:/)).toBeInTheDocument()
  })

  it('renders ApprovalPendingBadge when execution has approval_pending', () => {
    const execution = {
      status: 'running' as const,
      approval_pending: true,
    } as never
    render(<ExecutionDetailTitleRowAddons execution={execution} />)
    expect(screen.getByText('Pending approval')).toBeInTheDocument()
  })

  it('links the retried-from label to the source execution', () => {
    const execution = {
      status: 'running' as const,
      retried_from_execution_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    } as never
    render(<ExecutionDetailTitleRowAddons execution={execution} />)
    expect(screen.getByRole('link', { name: 'Retried from: aaaaaaaa' })).toHaveAttribute(
      'href',
      '/executions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee?history=closed'
    )
  })

  it('does not render retried-from label for an ordinary execution', () => {
    const execution = {
      status: 'running' as const,
    } as never
    render(<ExecutionDetailTitleRowAddons execution={execution} />)
    expect(screen.queryByTestId('retried-from-badge')).not.toBeInTheDocument()
  })
})
