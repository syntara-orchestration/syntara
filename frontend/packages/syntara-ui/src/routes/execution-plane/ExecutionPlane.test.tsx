import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { AppRoute } from '../../app/AppRoute'
import { executionPlaneClient } from '../../client'
import { useCanI } from '../../hooks/useCanI'
import { AlertProvider } from '../../providers/alerts/AlertProvider'
import { assertUrlParam } from '../../test/filter-test-helpers'
import { expectPageTitle } from '../../test/pageTitle'
import { routerTestState } from '../../test/setup'

import ExecutionPlane from './ExecutionPlane'

const mockDeleteMutate = vi.fn()
const mockHealthMutate = vi.fn()
const mockPatchMutateAsync = vi.fn()

vi.mock('../../client', () => ({
  executionPlaneClient: {
    useQuery: vi.fn(),
    useMutation: vi.fn((method: string) => {
      if (method === 'patch') {
        return { mutateAsync: mockPatchMutateAsync, isPending: false }
      }
      if (method === 'get') {
        return { mutate: mockHealthMutate, isPending: false }
      }
      return { mutate: mockDeleteMutate, isPending: false }
    }),
  },
  authMiddleware: { onRequest: vi.fn(({ request }: { request: unknown }) => request) },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

vi.mock('../../hooks/useCanI', () => ({
  useCanI: vi.fn(() => ({ allowed: true, isChecking: false, isError: false })),
}))

vi.mock('../../hooks/routing/useLocation', () => ({
  useLocation: () => '/execution-plane',
}))

const mockSearchParams = new URLSearchParams()
const mockSetSearchParams = vi.fn()

vi.mock('../../hooks/routing/useSearchParams', () => ({
  useSearchParams: () => [mockSearchParams, mockSetSearchParams],
}))

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false },
  },
})

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <AlertProvider>{children}</AlertProvider>
  </QueryClientProvider>
)

const mockTargets = [
  {
    id: 'et-001',
    cluster_id: 'cl-001',
    name: 'Prod OpenShift West',
    backend_type: 'kubernetes',
    endpoint: 'https://api.west.example.com',
    placement: {
      type: 'kubernetes' as const,
      namespace: 'syntara-workers',
      node_selectors: ['workload=automation'],
      tolerations: [],
    },
    status: 'active',
    enabled: true,
    is_default: true,
    status_message: null,
    labels: { region: 'us-west', env: 'prod' },
    created_at: '2026-01-01T00:00:00Z',
    last_ran_at: null,
  },
  {
    id: 'et-002',
    cluster_id: 'cl-002',
    name: 'Staging OpenShift',
    backend_type: 'kubernetes',
    endpoint: 'https://api.staging.example.com',
    placement: {
      type: 'kubernetes' as const,
      namespace: 'syntara-staging',
      node_selectors: [],
      tolerations: [],
    },
    status: 'bootstrapping',
    enabled: false,
    is_default: false,
    status_message: 'Waiting for workers',
    labels: { env: 'staging' },
    created_at: '2026-01-02T00:00:00Z',
    last_ran_at: null,
  },
]

function mockFacadeQuery(overrides: Record<string, unknown> = {}) {
  vi.mocked(executionPlaneClient.useQuery).mockReturnValue({
    data: { resources: mockTargets, next: null, prev: null, total: mockTargets.length },
    isPending: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
    ...overrides,
  } as ReturnType<typeof executionPlaneClient.useQuery>)
}

describe('ExecutionPlane', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSearchParams.forEach((_value, key) => mockSearchParams.delete(key))
    vi.mocked(useCanI).mockReturnValue({ allowed: true, isChecking: false, isError: false })
    mockFacadeQuery()
  })

  it('lists execution targets with required columns and row actions', async () => {
    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByRole('heading', { level: 1, name: 'Execution Plane' })).toBeInTheDocument()
    expectPageTitle(['Execution Plane'])
    expect(
      screen.getByText('Configure execution plane workers, groups, and connectivity for on-cluster workload execution.')
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Prod OpenShift West' })).toHaveAttribute('href', '/execution-plane/et-001')
    expect(screen.getByRole('link', { name: 'Staging OpenShift' })).toHaveAttribute('href', '/execution-plane/et-002')
    expect(screen.getByText('cl-001')).toBeInTheDocument()
    expect(screen.getByText('Active')).toBeInTheDocument()
    expect(screen.getByText('workload=automation')).toBeInTheDocument()
    expect(screen.queryByText('region=us-west')).not.toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Toggle Prod OpenShift West' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Toggle Staging OpenShift' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Actions for Prod OpenShift West' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Actions for Staging OpenShift' })).toBeInTheDocument()
  })

  it('links to the edit page from the row actions menu', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    await user.click(await screen.findByRole('button', { name: 'Actions for Staging OpenShift' }))
    expect(screen.getByRole('menuitem', { name: /Edit execution target/i })).toHaveAttribute(
      'href',
      '/execution-plane/et-002/edit'
    )

    expect(routerTestState.navigate).not.toHaveBeenCalled()
  })

  it('opens delete confirmation from the row actions menu', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    await user.click(await screen.findByRole('button', { name: 'Actions for Staging OpenShift' }))
    await user.click(screen.getByRole('menuitem', { name: /Delete execution target/i }))

    expect(await screen.findByText('Delete execution target?')).toBeInTheDocument()
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(/Staging OpenShift/)).toBeInTheDocument()
    expect(within(dialog).getByRole('checkbox', { name: /permanently deleted/i })).toBeInTheDocument()
  })

  it('tests connection from the row actions menu and shows a success toast', async () => {
    const user = userEvent.setup()
    mockHealthMutate.mockImplementation(
      (_params: unknown, callbacks?: { onSuccess?: (data: unknown) => void; onSettled?: () => void }) => {
        callbacks?.onSuccess?.({ healthy: true, message: null, skipped: false })
        callbacks?.onSettled?.()
      }
    )

    render(<ExecutionPlane />, { wrapper })

    await user.click(await screen.findByRole('button', { name: 'Actions for Staging OpenShift' }))
    await user.click(screen.getByRole('menuitem', { name: /Test connection/i }))

    expect(mockHealthMutate).toHaveBeenCalledWith(
      { params: { path: { target_id: 'et-002' } } },
      expect.objectContaining({ onSuccess: expect.any(Function) as unknown as () => void })
    )
    expect(await screen.findByText('Connection successful')).toBeInTheDocument()
    expect(screen.getByText('Successfully connected to execution target "Staging OpenShift".')).toBeInTheDocument()
  })

  it('shows the failure reason when test connection returns unhealthy', async () => {
    const user = userEvent.setup()
    mockHealthMutate.mockImplementation(
      (_params: unknown, callbacks?: { onSuccess?: (data: unknown) => void; onSettled?: () => void }) => {
        callbacks?.onSuccess?.({
          healthy: false,
          message: 'Unable to reach execution target',
          skipped: false,
        })
        callbacks?.onSettled?.()
      }
    )

    render(<ExecutionPlane />, { wrapper })

    await user.click(await screen.findByRole('button', { name: 'Actions for Staging OpenShift' }))
    await user.click(screen.getByRole('menuitem', { name: /Test connection/i }))

    expect(await screen.findByText('Connection failed')).toBeInTheDocument()
    expect(screen.getByText('Unable to reach execution target')).toBeInTheDocument()
  })

  it('disables Test connection only for the target whose request is pending', async () => {
    const user = userEvent.setup()
    mockHealthMutate.mockImplementation(() => {
      // Leave pending — do not call onSettled
    })

    render(<ExecutionPlane />, { wrapper })

    await user.click(await screen.findByRole('button', { name: 'Actions for Staging OpenShift' }))
    await user.click(screen.getByRole('menuitem', { name: /Test connection/i }))

    await user.click(await screen.findByRole('button', { name: 'Actions for Staging OpenShift' }))
    expect(screen.getByRole('menuitem', { name: /Test connection/i })).toHaveAttribute('aria-disabled', 'true')
    expect(mockHealthMutate).toHaveBeenCalledTimes(1)

    await user.keyboard('{Escape}')
    await user.click(await screen.findByRole('button', { name: 'Actions for Prod OpenShift West' }))
    expect(screen.getByRole('menuitem', { name: /Test connection/i })).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('disables edit and delete kebab actions when update/delete are denied', async () => {
    vi.mocked(useCanI).mockImplementation((action) => ({
      allowed: action === 'create',
      isChecking: false,
      isError: false,
    }))
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    await user.click(await screen.findByRole('button', { name: 'Actions for Staging OpenShift' }))
    expect(screen.getByRole('menuitem', { name: /Edit execution target/i })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('menuitem', { name: /Delete execution target/i })).toHaveAttribute('aria-disabled', 'true')
  })

  it('treats 202 Accepted as success, refetches, and leaves the pagination cursor unchanged', async () => {
    const user = userEvent.setup()
    const refetch = vi.fn().mockResolvedValue(undefined)
    mockSearchParams.set('cursor', 'page-2-cursor')
    mockFacadeQuery({ refetch })

    mockDeleteMutate.mockImplementation(
      (_params: unknown, callbacks?: { onSuccess?: () => void; onSettled?: () => void }) => {
        callbacks?.onSuccess?.()
        callbacks?.onSettled?.()
      }
    )

    render(<ExecutionPlane />, { wrapper })

    await user.click(await screen.findByRole('button', { name: 'Actions for Staging OpenShift' }))
    await user.click(screen.getByRole('menuitem', { name: /Delete execution target/i }))

    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('checkbox', { name: /permanently deleted/i }))
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    expect(mockDeleteMutate).toHaveBeenCalledWith(
      { params: { path: { target_id: 'et-002' } } },
      expect.objectContaining({ onSuccess: expect.any(Function) as unknown as () => void })
    )
    expect(await screen.findByText('Deletion accepted')).toBeInTheDocument()
    expect(refetch).toHaveBeenCalled()
    expect(mockSetSearchParams).not.toHaveBeenCalled()
    expect(mockSearchParams.get('cursor')).toBe('page-2-cursor')
    // Target remains until a subsequent refetch returns updated data
    expect(screen.getByRole('link', { name: 'Staging OpenShift' })).toBeInTheDocument()
  })

  it('shows a Default badge next to the default execution target name', async () => {
    mockFacadeQuery()
    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByRole('link', { name: 'Prod OpenShift West' })).toBeInTheDocument()
    expect(screen.getByText('Default')).toBeInTheDocument()
  })

  it('opens the cannot-delete modal when deleting the default execution target', async () => {
    const user = userEvent.setup()
    mockFacadeQuery()

    render(<ExecutionPlane />, { wrapper })

    await user.click(await screen.findByRole('button', { name: 'Actions for Prod OpenShift West' }))
    await user.click(screen.getByRole('menuitem', { name: /Delete execution target/i }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Cannot delete default execution target')).toBeInTheDocument()
    expect(within(dialog).getByText(/Set another execution target as default before deleting/)).toBeInTheDocument()
    expect(within(dialog).getByText('Prod OpenShift West')).toBeInTheDocument()
    expect(within(dialog).queryByRole('checkbox', { name: /permanently deleted/i })).not.toBeInTheDocument()
    expect(mockDeleteMutate).not.toHaveBeenCalled()

    // Modal X also has accessible name "Close"; scope to the footer primary action.
    await user.click(within(within(dialog).getByRole('contentinfo')).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows an error alert for in-use conflict and keeps the target in the list', async () => {
    const user = userEvent.setup()
    const refetch = vi.fn().mockResolvedValue(undefined)
    mockFacadeQuery({ refetch })

    mockDeleteMutate.mockImplementation(
      (_params: unknown, callbacks?: { onError?: (error: unknown) => void; onSettled?: () => void }) => {
        callbacks?.onError?.({
          status: 409,
          detail: 'Execution target is in use and cannot be deleted',
        })
        callbacks?.onSettled?.()
      }
    )

    render(<ExecutionPlane />, { wrapper })

    await user.click(await screen.findByRole('button', { name: 'Actions for Staging OpenShift' }))
    await user.click(screen.getByRole('menuitem', { name: /Delete execution target/i }))

    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('checkbox', { name: /permanently deleted/i }))
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    expect(await screen.findByText('Delete failed')).toBeInTheDocument()
    expect(screen.getByText(/Execution target is in use and cannot be deleted/)).toBeInTheDocument()
    expect(refetch).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'Staging OpenShift' })).toBeInTheDocument()
  })

  it('requests execution targets from the facade endpoint with cursor query params', () => {
    render(<ExecutionPlane />, { wrapper })

    const call = vi.mocked(executionPlaneClient.useQuery).mock.calls[0]
    expect(call?.[0]).toBe('get')
    expect(call?.[1]).toBe('/api/execution_plane/v1/execution_targets')
    const queryParams = (call?.[2] as { params?: { query?: Record<string, unknown> } } | undefined)?.params?.query
    expect(queryParams).toMatchObject({
      limit: 20,
      include_total: true,
      sort: 'name',
    })
  })

  it('configures 30-second polling interval on the execution targets query', () => {
    render(<ExecutionPlane />, { wrapper })

    const call = vi.mocked(executionPlaneClient.useQuery).mock.calls[0]
    const queryOptions = call?.[3] as { refetchInterval?: number } | undefined
    expect(queryOptions?.refetchInterval).toBe(30_000)
  })

  it('wires pagination footer from facade response cursors and total', async () => {
    mockFacadeQuery({
      data: {
        resources: mockTargets,
        next: 'next-cursor',
        prev: null,
        total: 42,
      },
    })

    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByText('Prod OpenShift West')).toBeInTheDocument()
    expect(screen.queryAllByText((_, el) => (el?.textContent ?? '').includes('of 42'))).not.toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Go to next page' })).toBeEnabled()
  })

  it('shows empty state with configure path when no targets exist', async () => {
    mockFacadeQuery({ data: { resources: [], next: null, prev: null, total: 0 } })

    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByText('No execution targets yet')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Configure execution target' }).length).toBeGreaterThan(0)
  })

  it('hides configure action in empty state when user cannot create execution targets', async () => {
    vi.mocked(useCanI).mockReturnValue({ allowed: false, isChecking: false, isError: false })
    mockFacadeQuery({ data: { resources: [], next: null, prev: null, total: 0 } })

    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByText('No execution targets yet')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Configure execution target' })).not.toBeInTheDocument()
  })

  it('navigates to create from the toolbar configure action', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByRole('link', { name: 'Prod OpenShift West' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Configure execution target' }))

    expect(routerTestState.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: AppRoute.ExecutionPlane.Create })
    )
  })

  it('shows filter-empty state and toolbar when filters are active but no targets match', async () => {
    mockSearchParams.set('name[contains]', 'no-match')
    mockFacadeQuery({ data: { resources: [], next: null, prev: null, total: 0 } })

    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByText('No results found')).toBeInTheDocument()
    expect(screen.queryByText('No execution targets yet')).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('Filter by name')).toBeInTheDocument()
  })

  it('shows loading state while the facade query is pending', () => {
    mockFacadeQuery({
      data: undefined,
      isPending: true,
      isFetching: true,
      error: null,
    })

    render(<ExecutionPlane />, { wrapper })

    expect(screen.getByTestId('loading-state')).toBeInTheDocument()
  })

  it('shows error state when the facade query fails', async () => {
    mockFacadeQuery({
      data: undefined,
      error: { title: 'Internal Error', detail: 'boom', status: 500 },
      isPending: false,
    })

    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByRole('heading', { name: 'Error loading execution targets' })).toBeInTheDocument()
    expect(screen.getByText('boom')).toBeInTheDocument()
    expect(screen.queryByText('Prod OpenShift West')).not.toBeInTheDocument()
  })

  it('retries the facade query when Retry is clicked', async () => {
    const user = userEvent.setup()
    const refetch = vi.fn().mockResolvedValue(undefined)
    mockFacadeQuery({
      data: undefined,
      error: { title: 'Internal Error', detail: 'boom', status: 500, retryable: true },
      isPending: false,
      refetch,
    })

    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByRole('heading', { name: 'Error loading execution targets' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetch).toHaveBeenCalled()
  })

  it('writes name filter to URL search params', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByText('Prod OpenShift West')).toBeInTheDocument()

    await user.type(screen.getByPlaceholderText('Filter by name'), 'staging')
    await user.keyboard('{Enter}')

    assertUrlParam(mockSetSearchParams, 'name[contains]', 'staging')
  })

  it('applies status filter as status[in] when selecting an option', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByText('Prod OpenShift West')).toBeInTheDocument()

    const filters = screen.getByRole('search', { name: 'Filters' })
    // Scope to toolbar — table also has a sortable "Name" header button
    const fieldSelector = within(filters).getByRole('button', { name: 'Name' })
    await user.click(fieldSelector)
    await user.click(screen.getByRole('option', { name: 'Status' }))

    const valueToggle = within(filters).getByRole('button', { name: /select values|filter by status/i })
    await user.click(valueToggle)
    await user.click(screen.getByRole('checkbox', { name: 'Active' }))

    await waitFor(() => {
      assertUrlParam(mockSetSearchParams, 'status[in]', 'active')
    })
  }, 10_000)

  it('applies state filter as enabled when selecting Enabled', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    expect(await screen.findByText('Prod OpenShift West')).toBeInTheDocument()

    const filters = screen.getByRole('search', { name: 'Filters' })
    const fieldSelector = within(filters).getByRole('button', { name: 'Name' })
    await user.click(fieldSelector)
    await user.click(screen.getByRole('option', { name: 'State' }))

    const valueToggle = within(filters).getByRole('button', { name: /filter by state/i })
    await user.click(valueToggle)
    await user.click(screen.getByRole('option', { name: 'Enabled' }))

    await waitFor(() => {
      assertUrlParam(mockSetSearchParams, 'enabled', 'true')
    })
  }, 10_000)

  it('renders sortable headers for name, cluster, status, and state', () => {
    render(<ExecutionPlane />, { wrapper })

    for (const name of [/^Name$/i, /^OpenShift Cluster$/i, /^Status$/i, /^State$/i]) {
      const header = screen.getByRole('columnheader', { name })
      expect(within(header).getByRole('button')).toBeInTheDocument()
    }

    const nodeSelectorHeader = screen.getByRole('columnheader', { name: /OpenShift node selector/i })
    expect(within(nodeSelectorHeader).queryByRole('button')).not.toBeInTheDocument()
  })

  it('writes sort URL param when a column header is clicked', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    const statusHeader = screen.getByRole('columnheader', { name: /^Status$/i })
    await user.click(within(statusHeader).getByRole('button'))

    await waitFor(() => {
      assertUrlParam(mockSetSearchParams, 'sort', 'status')
    })
  })

  it('can sort by cluster_id via the OpenShift Cluster column', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    const clusterHeader = screen.getByRole('columnheader', { name: /^OpenShift Cluster$/i })
    await user.click(within(clusterHeader).getByRole('button'))

    await waitFor(() => {
      assertUrlParam(mockSetSearchParams, 'sort', 'cluster_id')
    })
  })

  it('can sort by enabled via the State column', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    const stateHeader = screen.getByRole('columnheader', { name: /^State$/i })
    await user.click(within(stateHeader).getByRole('button'))

    await waitFor(() => {
      assertUrlParam(mockSetSearchParams, 'sort', 'enabled')
    })
  })

  it('toggles sort direction when clicking the default name column', async () => {
    const user = userEvent.setup()
    render(<ExecutionPlane />, { wrapper })

    const nameHeader = screen.getByRole('columnheader', { name: /^Name$/i })
    await user.click(within(nameHeader).getByRole('button'))

    await waitFor(() => {
      assertUrlParam(mockSetSearchParams, 'sort', '-name')
    })
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<ExecutionPlane />, { wrapper })
    await screen.findByRole('heading', { level: 1, name: 'Execution Plane' })
    expect(await axe(container)).toHaveNoViolations()
  })

  describe('State Toggle', () => {
    it('renders enabled/disabled switches for all targets', async () => {
      render(<ExecutionPlane />, { wrapper })

      expect(await screen.findByRole('switch', { name: 'Toggle Prod OpenShift West' })).toBeChecked()
      expect(screen.getByRole('switch', { name: 'Toggle Staging OpenShift' })).not.toBeChecked()
    })

    it('opens disable confirmation dialog when toggling an enabled target off', async () => {
      const user = userEvent.setup()
      render(<ExecutionPlane />, { wrapper })

      await user.click(await screen.findByRole('switch', { name: 'Toggle Prod OpenShift West' }))

      expect(await screen.findByRole('heading', { name: /disable execution target/i })).toBeInTheDocument()
      expect(mockPatchMutateAsync).not.toHaveBeenCalled()
    })

    it('calls patch mutation to enable a disabled target without confirmation', async () => {
      mockPatchMutateAsync.mockResolvedValue({})
      const refetch = vi.fn().mockResolvedValue(undefined)
      mockFacadeQuery({ refetch })
      const user = userEvent.setup()
      render(<ExecutionPlane />, { wrapper })

      await user.click(await screen.findByRole('switch', { name: 'Toggle Staging OpenShift' }))

      await waitFor(() => {
        expect(mockPatchMutateAsync).toHaveBeenCalledWith({
          params: { path: { target_id: 'et-002' } },
          body: { enabled: true },
        })
      })
      await waitFor(() => {
        expect(refetch).toHaveBeenCalled()
      })
      expect(screen.queryByRole('heading', { name: /disable execution target/i })).not.toBeInTheDocument()
    })

    it('calls patch mutation with enabled: false after confirming disable dialog', async () => {
      mockPatchMutateAsync.mockResolvedValue({})
      const refetch = vi.fn().mockResolvedValue(undefined)
      mockFacadeQuery({ refetch })
      const user = userEvent.setup()
      render(<ExecutionPlane />, { wrapper })

      await user.click(await screen.findByRole('switch', { name: 'Toggle Prod OpenShift West' }))
      expect(await screen.findByRole('heading', { name: /disable execution target/i })).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Disable' }))

      await waitFor(() => {
        expect(mockPatchMutateAsync).toHaveBeenCalledWith({
          params: { path: { target_id: 'et-001' } },
          body: { enabled: false },
        })
      })
      await waitFor(() => {
        expect(refetch).toHaveBeenCalled()
      })
    })

    it('shows error alert and rolls back when enable patch fails', async () => {
      mockPatchMutateAsync.mockRejectedValue(new Error('Server error'))
      const user = userEvent.setup()
      render(<ExecutionPlane />, { wrapper })

      const toggle = await screen.findByRole('switch', { name: 'Toggle Staging OpenShift' })
      await user.click(toggle)

      expect(await screen.findByText('Failed to enable execution target')).toBeInTheDocument()
      await waitFor(() => {
        expect(screen.getByRole('switch', { name: 'Toggle Staging OpenShift' })).not.toBeChecked()
      })
    })

    it('aria-disables toggle switch when canUpdate is false', async () => {
      vi.mocked(useCanI).mockImplementation((action) => ({
        allowed: action === 'create' || action === 'delete',
        isChecking: false,
        isError: false,
      }))
      render(<ExecutionPlane />, { wrapper })

      const toggle = await screen.findByRole('switch', { name: 'Toggle Prod OpenShift West' })
      // Keep focusable (no native disabled) so the permission tooltip still receives hover/focus.
      expect(toggle).not.toBeDisabled()
      expect(toggle).toHaveAttribute('aria-disabled', 'true')
    })
  })
})
