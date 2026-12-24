import { ActivityTypeEnum, TriggerTypeEnum } from '@syntara/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { axe } from 'vitest-axe'

import type { ShikiTokenLines } from '../../components/details/shiki-service'

import { StepExecutionDetailsPanel } from './StepExecutionDetailsPanel'

vi.mock('../../providers/theme/useColorScheme', () => ({
  useColorScheme: () => ({
    colorScheme: 'dark',
    setColorScheme: vi.fn(),
    toggleColorScheme: vi.fn(),
  }),
}))

const {
  mockHighlightCode,
  mockHighlightCodeSync,
  mockIsShikiReady,
  mockPreloadShiki,
  mockLoadShikiService,
  mockService,
} = vi.hoisted(() => {
  const mockHighlightCode = vi.fn<(source: string, language: string) => Promise<ShikiTokenLines>>()
  const mockHighlightCodeSync = vi.fn<(source: string, language: string) => ShikiTokenLines>()
  const mockIsShikiReady = vi.fn<() => boolean>()
  const mockPreloadShiki = vi.fn<() => Promise<void>>()
  const mockService = {
    highlightCode: mockHighlightCode,
    highlightCodeSync: mockHighlightCodeSync,
    isShikiReady: mockIsShikiReady,
    preloadShiki: mockPreloadShiki,
  }

  return {
    mockHighlightCode,
    mockHighlightCodeSync,
    mockIsShikiReady,
    mockPreloadShiki,
    mockLoadShikiService: vi.fn<() => Promise<typeof mockService>>(),
    mockService,
  }
})

vi.mock('../../components/details/shiki-service-loader', () => ({
  getLoadedShikiService: () => mockService,
  loadShikiService: mockLoadShikiService,
}))

const mockActivityData = {
  resources: [
    {
      activity_name: 'run_aap_vm',
      input_data: { host: '10.0.0.1', template_id: 42 },
      output_data: { status: 'ok', stdout: 'VM provisioned successfully' },
      status: 'completed',
    },
  ],
}

const mockUseQuery =
  vi.fn<() => { data: unknown; isLoading: boolean; error: unknown; refetch: () => Promise<unknown> }>()

vi.mock('../../client', () => ({
  executionsClient: {
    useQuery: (...args: unknown[]) => mockUseQuery(...(args as [])),
  },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
)

function expectCodeToContain(text: string) {
  expect(screen.getAllByRole('code').some((code) => code.textContent?.includes(text))).toBe(true)
}

const defaultProps = {
  stepId: 'run_aap_vm',
  stepName: 'Run AAP VM',
  executionId: 'exec-123',
  stepState: {
    activityId: 'run_aap_vm',
    status: 'completed' as const,
    startedAt: '2024-01-01T10:00:00Z',
    completedAt: '2024-01-01T10:01:30Z',
  },
}

describe('StepExecutionDetailsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPreloadShiki.mockResolvedValue(undefined)
    mockHighlightCode.mockImplementation((source) =>
      Promise.resolve(source.split('\n').map((line) => [{ content: line, style: {} }]))
    )
    mockHighlightCodeSync.mockImplementation((source) =>
      source.split('\n').map((line) => [{ content: line, style: {} }])
    )
    mockIsShikiReady.mockReturnValue(true)
    mockLoadShikiService.mockResolvedValue(mockService)
    mockUseQuery.mockReturnValue({ data: mockActivityData, isLoading: false, error: null, refetch: vi.fn() })
  })

  it('renders the step name in the header', () => {
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    expect(screen.getByRole('heading', { name: 'Run AAP VM' })).toBeInTheDocument()
  })

  it('renders step status in the header', () => {
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    expect(screen.getByText('Successful')).toBeInTheDocument()
  })

  it('does not show retry markers beside the selected step status without a retry baseline', () => {
    render(
      <StepExecutionDetailsPanel
        {...defaultProps}
        stepState={{ ...defaultProps.stepState, status: 'failed' }}
        stepType="script"
      />,
      { wrapper }
    )

    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.queryByText('Retained failure')).not.toBeInTheDocument()
  })

  it('shows retry markers in the selected step details header for a retry execution', () => {
    render(
      <StepExecutionDetailsPanel
        {...defaultProps}
        stepType="script"
        replayBaselineAt="2024-01-01T12:00:00Z"
        stepState={{
          ...defaultProps.stepState,
          startedAt: '2024-01-01T10:00:00Z',
          completedAt: '2024-01-01T10:01:30Z',
        }}
      />,
      { wrapper }
    )

    const header = screen.getByRole('group', { name: 'Step details header' })
    expect(within(header).getByText('Successful')).toBeInTheDocument()
    expect(within(header).getByText('Reused output')).toBeInTheDocument()
  })

  it('shows reused trigger input in the selected step details header', () => {
    render(
      <StepExecutionDetailsPanel
        {...defaultProps}
        stepType="manual_trigger"
        replayBaselineAt="2024-01-01T12:00:00Z"
        stepState={{
          ...defaultProps.stepState,
          startedAt: '2024-01-01T10:00:00Z',
          completedAt: '2024-01-01T10:00:01Z',
        }}
      />,
      { wrapper }
    )

    const header = screen.getByRole('group', { name: 'Step details header' })
    expect(within(header).getByText('Reused trigger input')).toBeInTheDocument()
    expect(within(header).queryByText('Reused output')).not.toBeInTheDocument()
  })

  it('shows a retained-failure marker in the selected step details header', () => {
    render(
      <StepExecutionDetailsPanel
        {...defaultProps}
        stepType="script"
        replayBaselineAt="2024-01-01T12:00:00Z"
        stepState={{
          ...defaultProps.stepState,
          status: 'failed',
          startedAt: '2024-01-01T10:00:00Z',
          completedAt: '2024-01-01T10:01:30Z',
        }}
      />,
      { wrapper }
    )

    const header = screen.getByRole('group', { name: 'Step details header' })
    expect(within(header).getByText('Failed')).toBeInTheDocument()
    expect(within(header).getByText('Retained failure')).toBeInTheDocument()
    expect(within(header).queryByText('Reused output')).not.toBeInTheDocument()
  })

  it('renders Input and Output panes side by side', () => {
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    expect(screen.getByText('Parameters')).toBeInTheDocument()
    expect(screen.getByText('Output')).toBeInTheDocument()
  })

  it('shows input data in the input pane by default (JSON view)', async () => {
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    await waitFor(() => expectCodeToContain('"host"'))
    expectCodeToContain('"10.0.0.1"')
  })

  it('keeps the parameter viewer and previews saved retry inputs over the resolved values', async () => {
    const user = userEvent.setup()
    const retryInputOverride = {
      target: { id: 'run_aap_vm', name: 'Run AAP VM', parameterNames: ['host', 'template_id'] },
      canEdit: true,
      isDisabled: false,
      savedOverride: { host: 'retry.example' },
      draft: undefined,
      error: undefined,
      isEditing: false,
      onEdit: vi.fn(),
      onCancel: vi.fn(),
      onSave: vi.fn(),
      onDraftChange: vi.fn(),
    }

    render(<StepExecutionDetailsPanel {...defaultProps} retryInputOverride={retryInputOverride} />, { wrapper })

    expect(screen.getByRole('textbox', { name: 'Search input parameters data' })).toBeInTheDocument()
    expect(screen.getByLabelText('Input parameters view selection')).toBeInTheDocument()
    expect(screen.getByText('Edited for retry')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit parameters for retry' })).toBeInTheDocument()
    await waitFor(() => expectCodeToContain('"host": "retry.example"'))
    expectCodeToContain('"template_id": 42')
    expect(mockActivityData.resources[0]?.input_data).toEqual({ host: '10.0.0.1', template_id: 42 })

    await user.click(screen.getAllByRole('button', { name: 'Table' })[0])
    expect(screen.getByLabelText('Input data')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Edit parameters for retry' }))
    expect(retryInputOverride.onEdit).toHaveBeenCalledWith(
      'run_aap_vm',
      JSON.stringify({ host: 'retry.example', template_id: 42 }, null, 2)
    )
  })

  it('replaces parameter and output panes with the retry editor while editing', () => {
    const retryInputOverride = {
      target: { id: 'run_aap_vm', name: 'Run AAP VM', parameterNames: ['host', 'template_id'] },
      canEdit: true,
      isDisabled: false,
      savedOverride: { host: 'retry.example' },
      draft: JSON.stringify({ host: 'retry.example', template_id: 42 }, null, 2),
      error: undefined,
      isEditing: true,
      onEdit: vi.fn(),
      onCancel: vi.fn(),
      onSave: vi.fn(),
      onDraftChange: vi.fn(),
    }

    render(<StepExecutionDetailsPanel {...defaultProps} retryInputOverride={retryInputOverride} />, { wrapper })

    expect(screen.getByRole('textbox', { name: 'Input parameters for Run AAP VM' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reset parameters' })).toBeInTheDocument()
    expect(screen.queryByText('Output')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Input parameters view selection')).not.toBeInTheDocument()
  })

  it('shows output data in the output pane by default (JSON view)', async () => {
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    await waitFor(() => expectCodeToContain('"stdout"'))
    expectCodeToContain('"VM provisioned successfully"')
  })

  it('orders form-trigger parameters and response fields in each data view', async () => {
    const user = userEvent.setup()
    const fieldOrder = ['deployment_name', 'environment', 'id']
    mockUseQuery.mockReturnValue({
      data: {
        resources: [
          {
            activity_name: 'form-trigger-1',
            input_data: { id: '42', environment: 'stage', deployment_name: 'blue' },
            output_data: {
              response_data: { id: '42', environment: 'stage', deployment_name: 'blue' },
            },
            status: 'completed',
          },
        ],
      },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })

    render(
      <StepExecutionDetailsPanel
        {...defaultProps}
        stepId="form-trigger-1"
        stepName="Launch form"
        stepType={TriggerTypeEnum.FORM_TRIGGER}
        formFieldOrder={fieldOrder}
      />,
      { wrapper }
    )

    const [parametersJson, outputJson] = screen.getAllByRole('code')
    const orderedFieldsPattern = /"deployment_name"[\s\S]*"environment"[\s\S]*"id"/
    expect(parametersJson).toHaveTextContent(orderedFieldsPattern)
    expect(outputJson).toHaveTextContent(orderedFieldsPattern)

    const tableButtons = screen.getAllByRole('button', { name: 'Table' })
    await user.click(tableButtons[0])
    await user.click(tableButtons[1])
    const grids = screen.getAllByRole('grid', { name: 'Input data' })
    expect(
      within(grids[0])
        .getAllByRole('columnheader')
        .map((header) => header.textContent)
    ).toEqual(fieldOrder)
    expect(
      within(grids[1])
        .getAllByRole('columnheader')
        .map((header) => header.textContent)
    ).toEqual(['response_data'])
    expect(within(grids[1]).getByRole('row', { name: /"deployment_name"/ })).toHaveTextContent(orderedFieldsPattern)

    const schemaButtons = screen.getAllByRole('button', { name: 'Schema' })
    await user.click(schemaButtons[0])
    await user.click(schemaButtons[1])
    for (const tree of screen.getAllByRole('tree', { name: 'Input schema' })) {
      const fieldNames = ['T deployment_name blue', 'T environment stage', 'T id 42']
      const orderedFields = fieldNames.map((name) =>
        within(tree).getByRole('treeitem', { name: new RegExp(`^${name}$`) })
      )
      expect(
        within(tree).getAllByRole('treeitem', {
          name: /^T (deployment_name blue|environment stage|id 42)$/,
        })
      ).toEqual(orderedFields)
    }
  })

  it('leaves form-prompt parameters alone while ordering response_data', () => {
    const fieldOrder = ['deployment_name', 'environment', 'id']
    mockUseQuery.mockReturnValue({
      data: {
        resources: [
          {
            activity_name: 'form-prompt-1',
            input_data: { id: 'prompt-1', form_definition: { fields: fieldOrder } },
            output_data: {
              status: 'submitted',
              response_data: { id: '42', environment: 'stage', deployment_name: 'blue' },
            },
            status: 'completed',
          },
        ],
      },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })

    render(
      <StepExecutionDetailsPanel
        {...defaultProps}
        stepId="form-prompt-1"
        stepName="Intake form"
        stepType={ActivityTypeEnum.FORM_PROMPT}
        formFieldOrder={fieldOrder}
      />,
      { wrapper }
    )

    const [parametersJson, outputJson] = screen.getAllByRole('code')
    expect(parametersJson).toHaveTextContent(/"id"[\s\S]*"form_definition"/)
    expect(outputJson).toHaveTextContent(/"deployment_name"[\s\S]*"environment"[\s\S]*"id"/)
  })

  describe('pane layout', () => {
    it('expanding parameters hides the output pane', async () => {
      const user = userEvent.setup()
      render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Expand parameters panel' }))

      expect(screen.getByText('Parameters')).toBeInTheDocument()
      expect(screen.queryByText('Output')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Restore parameters panel layout', pressed: true })).toBeInTheDocument()
    })

    it('expanding output hides the parameters pane', async () => {
      const user = userEvent.setup()
      render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Expand output panel' }))

      expect(screen.getByText('Output')).toBeInTheDocument()
      expect(screen.queryByText('Parameters')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Restore output panel layout', pressed: true })).toBeInTheDocument()
    })

    it('restores split layout from an expanded parameters pane', async () => {
      const user = userEvent.setup()
      render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Expand parameters panel' }))
      await user.click(screen.getByRole('button', { name: 'Restore parameters panel layout' }))

      expect(screen.getByText('Parameters')).toBeInTheDocument()
      expect(screen.getByText('Output')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Expand parameters panel' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Expand output panel' })).toBeInTheDocument()
    })

    it('resets to split layout when stepId changes', async () => {
      const user = userEvent.setup()
      const { rerender } = render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Expand parameters panel' }))
      expect(screen.queryByText('Output')).not.toBeInTheDocument()

      rerender(<StepExecutionDetailsPanel {...defaultProps} stepId="provision_disk" stepName="Provision disk" />)

      expect(screen.getByText('Parameters')).toBeInTheDocument()
      expect(screen.getByText('Output')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Expand parameters panel' })).toBeInTheDocument()
    })
  })

  it('renders schema view when switching to Schema', async () => {
    const user = userEvent.setup()
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    const schemaButtons = screen.getAllByRole('button', { name: 'Schema' })
    await user.click(schemaButtons[0])

    expect(screen.getByLabelText('Input schema')).toBeInTheDocument()
  })

  it('renders table view when switching to Table', async () => {
    const user = userEvent.setup()
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    const tableButtons = screen.getAllByRole('button', { name: 'Table' })
    await user.click(tableButtons[0])

    expect(screen.getByLabelText('Input data')).toBeInTheDocument()
  })

  it('shows loading spinner when data is loading', () => {
    mockUseQuery.mockReturnValue({ data: null, isLoading: true, error: null, refetch: vi.fn() })
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    expect(screen.getByRole('progressbar')).toBeInTheDocument()
  })

  it('shows fetched JSON while syntax highlighting is still loading', async () => {
    mockIsShikiReady.mockReturnValue(false)
    let finishPreload: (() => void) | undefined
    const preloadPromise = new Promise<void>((resolve) => {
      finishPreload = resolve
    })
    mockPreloadShiki.mockReturnValue(preloadPromise)
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    await waitFor(() => expect(mockPreloadShiki).toHaveBeenCalled())
    expectCodeToContain('"host"')
    expectCodeToContain('"10.0.0.1"')
    expect(mockHighlightCode).not.toHaveBeenCalled()

    await act(async () => {
      finishPreload?.()
      await preloadPromise
    })
  })

  it('shows empty state when output data is null', () => {
    mockUseQuery.mockReturnValue({
      data: { resources: [{ activity_name: 'run_aap_vm', output_data: null }] },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    expect(screen.getByText('No output data')).toBeInTheDocument()
  })

  it('shows empty state when input data is null', () => {
    mockUseQuery.mockReturnValue({
      data: { resources: [{ activity_name: 'run_aap_vm', input_data: undefined }] },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    expect(screen.getByText('No parameters data')).toBeInTheDocument()
  })

  // A pre-resolved (mock data) predecessor was never actually run by the
  // backend, so there is no ActivityExecution record and the activities REST query
  // returns nothing for it. The mock output supplied via "Set mock data" is carried
  // on the skipped step's ActivityState (stepState.outputData) and must still be
  // shown in the Output pane instead of an empty state.
  it('shows the supplied mock output for a pre-resolved (skipped) node when no activity record exists', () => {
    mockUseQuery.mockReturnValue({
      data: { resources: [] },
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })

    render(
      <StepExecutionDetailsPanel
        {...defaultProps}
        stepState={{
          activityId: 'first_action',
          status: 'skipped',
          startedAt: null,
          completedAt: null,
          outputData: { hostname: 'mock-server', load: 0.75, status: 'degraded' },
        }}
      />,
      { wrapper }
    )

    expect(screen.queryByText('No output data')).not.toBeInTheDocument()
    expect(screen.getByText(/"hostname"/)).toBeInTheDocument()
    expect(screen.getByText(/"mock-server"/)).toBeInTheDocument()
  })

  it('passes activity_name as query parameter for server-side filtering', () => {
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    expect(mockUseQuery).toHaveBeenCalledWith(
      'get',
      '/executions/{execution_id}/activities',
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        params: expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          query: expect.objectContaining({ activity_name: 'run_aap_vm' }),
        }),
      }),
      expect.anything()
    )
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    let results: Awaited<ReturnType<typeof axe>>
    await act(async () => {
      results = await axe(container)
    })
    expect(results!).toHaveNoViolations()
  })

  it('has no accessibility violations in loading state', async () => {
    mockUseQuery.mockReturnValue({ data: null, isLoading: true, error: null, refetch: vi.fn() })
    const { container } = render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    let results: Awaited<ReturnType<typeof axe>>
    await act(async () => {
      results = await axe(container)
    })
    expect(results!).toHaveNoViolations()
  })

  it('shows error state when activity data fetch fails', () => {
    const refetch = vi.fn()
    mockUseQuery.mockReturnValue({
      data: null,
      isLoading: false,
      error: new Error('Network error'),
      refetch,
    })

    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    expect(screen.getByText('Error loading activity data')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('calls refetch when retry is clicked on error state', async () => {
    const user = userEvent.setup()
    const refetch = vi.fn().mockResolvedValue(undefined)
    // retryable: true so ErrorState renders the Retry button
    const error = Object.assign(new Error('Network error'), { retryable: true })
    mockUseQuery.mockReturnValue({ data: null, isLoading: false, error, refetch })

    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetch).toHaveBeenCalledOnce()
  })

  it('renders without elapsed time when step has not started', () => {
    const propsWithoutStart = {
      ...defaultProps,
      stepState: undefined,
    }
    render(<StepExecutionDetailsPanel {...propsWithoutStart} />, { wrapper })

    expect(screen.queryByText(/Elapsed time:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/2024-01-01/)).not.toBeInTheDocument()
  })

  it('highlights search results in JSON view', async () => {
    const user = userEvent.setup()
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView

    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })
    expect(mockHighlightCodeSync).toHaveBeenCalledTimes(2)

    const searchInputs = screen.getAllByPlaceholderText('Search')
    await user.type(searchInputs[0], 'host')

    // Verify that mark elements are rendered (highlighted search results)
    await waitFor(() => expect(screen.getAllByRole('mark').length).toBeGreaterThan(0))
    expect(mockHighlightCodeSync).toHaveBeenCalledTimes(2)
  })

  it('does not tokenize input or output after switching to schema and table views', async () => {
    const user = userEvent.setup()
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })
    expect(mockHighlightCodeSync).toHaveBeenCalledTimes(2)
    mockHighlightCodeSync.mockClear()

    const schemaButtons = screen.getAllByRole('button', { name: 'Schema' })
    await user.click(schemaButtons[0])
    await user.click(schemaButtons[1])

    const tableButtons = screen.getAllByRole('button', { name: 'Table' })
    await user.click(tableButtons[0])
    await user.click(tableButtons[1])

    expect(mockHighlightCodeSync).not.toHaveBeenCalled()
  })

  it('scrolls to first search match when typing in search', async () => {
    const user = userEvent.setup()
    const scrollTargets: Element[] = []
    const scrollIntoView = vi.fn(function (this: Element) {
      scrollTargets.push(this)
    })
    Element.prototype.scrollIntoView = scrollIntoView

    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    const searchInputs = screen.getAllByPlaceholderText('Search')
    await user.type(searchInputs[0], 'host')

    expect(searchInputs[0]).toHaveValue('host')
    await waitFor(() => expect(scrollTargets).toContain(screen.getByRole('mark')))
  })

  it('clears search term when clear button is clicked', async () => {
    const user = userEvent.setup()
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    const searchInputs = screen.getAllByPlaceholderText('Search')
    await user.type(searchInputs[0], 'host')

    // PatternFly SearchInput clear button is labeled "Reset"
    const clearButton = screen.getAllByRole('button', { name: /reset/i })[0]
    await user.click(clearButton)

    expect(searchInputs[0]).toHaveValue('')
  })

  it('renders running status with elapsed time updating', () => {
    const propsWithRunning = {
      ...defaultProps,
      stepState: {
        activityId: 'run_aap_vm',
        status: 'running' as const,
        startedAt: new Date(Date.now() - 5000).toISOString(),
        completedAt: undefined,
      },
    }
    render(<StepExecutionDetailsPanel {...propsWithRunning} />, { wrapper })

    expect(screen.getByText('Running')).toBeInTheDocument()
    expect(screen.getByText(/Elapsed time:/)).toBeInTheDocument()
  })

  it('renders failed status with error styling on output', () => {
    const propsWithFailed = {
      ...defaultProps,
      stepState: {
        activityId: 'run_aap_vm',
        status: 'failed' as const,
        startedAt: '2024-01-01T10:00:00Z',
        completedAt: '2024-01-01T10:01:30Z',
      },
    }
    render(<StepExecutionDetailsPanel {...propsWithFailed} />, { wrapper })

    expect(screen.getByText('Failed')).toBeInTheDocument()
  })

  it('renders timing between the step name and status on one header row', () => {
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    const header = screen.getByRole('group', { name: 'Step details header' })
    const timing = within(header).getByRole('group', { name: 'Step timing and status' })
    expect(within(header).getByRole('heading', { name: 'Run AAP VM' })).toBeInTheDocument()
    expect(timing).toHaveTextContent(/Jan.*1.*2024.*-.*Jan.*1.*2024/i)
    expect(timing).not.toHaveTextContent(/Started:|Completed:/)
    expect(within(timing).getByText('Elapsed time: 1m 30s')).toBeInTheDocument()
    expect(within(header).getByText('Successful')).toBeInTheDocument()
  })

  it('does not show retry labels in the selected step details header without a retry baseline', () => {
    render(<StepExecutionDetailsPanel {...defaultProps} stepType="script" />, { wrapper })

    const header = screen.getByRole('group', { name: 'Step details header' })
    expect(within(header).getByText('Successful')).toBeInTheDocument()
    expect(within(header).queryByText('Reused output')).not.toBeInTheDocument()
    expect(within(header).queryByText('Reused trigger input')).not.toBeInTheDocument()
    expect(within(header).queryByText('Retained failure')).not.toBeInTheDocument()
  })

  it('renders only the start timestamp when completion time is missing', () => {
    const propsWithoutCompletedAt = {
      ...defaultProps,
      stepState: {
        ...defaultProps.stepState,
        completedAt: undefined,
      },
    }
    render(<StepExecutionDetailsPanel {...propsWithoutCompletedAt} />, { wrapper })

    expect(screen.getByText(/Jan.*1.*2024/i)).toBeInTheDocument()
    expect(screen.queryByText(/Started:|Completed:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Elapsed time:/)).not.toBeInTheDocument()
  })

  it('switches between different view modes for input pane', async () => {
    const user = userEvent.setup()
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    // Start in JSON view
    await waitFor(() => expectCodeToContain('"host"'))

    // Switch to Schema view
    const schemaButtons = screen.getAllByRole('button', { name: 'Schema' })
    await user.click(schemaButtons[0]) // First one is for Parameters/Input

    expect(screen.getByLabelText('Input schema')).toBeInTheDocument()

    // Switch to Table view
    const tableButtons = screen.getAllByRole('button', { name: 'Table' })
    await user.click(tableButtons[0])

    expect(screen.getByLabelText('Input data')).toBeInTheDocument()
  })

  it('switches between different view modes for output pane', async () => {
    const user = userEvent.setup()
    render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

    // Switch output to Schema view
    const schemaButtons = screen.getAllByRole('button', { name: 'Schema' })
    await user.click(schemaButtons[1]) // Second one is for Output

    // InputSchemaView has aria-label="Input schema", verify output schema is rendered
    expect(screen.getByLabelText('Input schema')).toBeInTheDocument()
  })

  describe('ApprovalAuditSection', () => {
    const approvalOutputData = {
      resources: [
        {
          activity_name: 'review_deployment',
          input_data: { prompt: 'Approve deployment' },
          output_data: {
            status: 'completed',
            decision: 'approved',
            decided_by: 'jsmith',
            decided_at: '2026-06-15T08:00:01.000Z',
            decision_notes: 'Verified staging tests pass.',
          },
          status: 'completed',
        },
      ],
    }

    it('renders approval audit strip when output contains approval data', () => {
      mockUseQuery.mockReturnValue({ data: approvalOutputData, isLoading: false, error: null, refetch: vi.fn() })
      render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      expect(screen.getByText('Decision')).toBeInTheDocument()
      expect(screen.getByText('Approved')).toBeInTheDocument()
      expect(screen.getByText('Decided by')).toBeInTheDocument()
      expect(screen.getByText('jsmith')).toBeInTheDocument()
      expect(screen.getByText('Decided at')).toBeInTheDocument()
      expect(screen.getByText('Notes')).toBeInTheDocument()
      expect(screen.getByText('Verified staging tests pass.')).toBeInTheDocument()
    })

    it('does not render approval audit strip for non-approval output', () => {
      render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      expect(screen.queryByText('Decision')).not.toBeInTheDocument()
      expect(screen.queryByText('Decided by')).not.toBeInTheDocument()
    })

    it('does not render notes section when decision_notes is absent', () => {
      const dataWithoutNotes = {
        resources: [
          {
            activity_name: 'review_deployment',
            input_data: {},
            output_data: {
              status: 'completed',
              decision: 'rejected',
              decided_by: 'admin',
              decided_at: '2026-06-15T09:00:00.000Z',
            },
            status: 'completed',
          },
        ],
      }
      mockUseQuery.mockReturnValue({ data: dataWithoutNotes, isLoading: false, error: null, refetch: vi.fn() })
      render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      expect(screen.getByText('Rejected')).toBeInTheDocument()
      expect(screen.queryByText('Notes')).not.toBeInTheDocument()
    })

    it('renders unknown decision with info fallback when decision is unmapped', () => {
      const dataWithUnknownDecision = {
        resources: [
          {
            activity_name: 'review_deployment',
            input_data: {},
            output_data: {
              status: 'completed',
              decision: 'deferred',
              decided_by: 'admin',
              decided_at: '2026-06-15T09:00:00.000Z',
            },
            status: 'completed',
          },
        ],
      }
      mockUseQuery.mockReturnValue({ data: dataWithUnknownDecision, isLoading: false, error: null, refetch: vi.fn() })
      render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      expect(screen.getByText('Deferred')).toBeInTheDocument()
      expect(screen.getByText('Decided by')).toBeInTheDocument()
      expect(screen.getByText('admin')).toBeInTheDocument()
    })

    it('has no accessibility violations with approval audit displayed', async () => {
      mockUseQuery.mockReturnValue({ data: approvalOutputData, isLoading: false, error: null, refetch: vi.fn() })
      const { container } = render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      let results: Awaited<ReturnType<typeof axe>>
      await act(async () => {
        results = await axe(container)
      })
      expect(results!).toHaveNoViolations()
    })
  })

  describe('AAP job link', () => {
    it('shows "View job in AAP" link for AAP step with job_url', () => {
      mockUseQuery.mockReturnValue({
        data: {
          resources: [
            {
              activity_name: 'run_aap_vm',
              input_data: {},
              output_data: { job_id: 123, job_url: 'https://aap.example.com/jobs/123' },
              status: 'running',
            },
          ],
        },
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(<StepExecutionDetailsPanel {...defaultProps} stepType="aap_job_template" />, { wrapper })

      const link = screen.getByRole('link', { name: /View job in AAP/i })
      expect(link).toHaveAttribute('href', 'https://aap.example.com/jobs/123')
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    })

    it('does not show AAP link for non-AAP step types', () => {
      render(<StepExecutionDetailsPanel {...defaultProps} stepType="script_python" />, { wrapper })

      expect(screen.queryByRole('link', { name: /View job in AAP/i })).not.toBeInTheDocument()
    })

    it('does not show AAP link when stepType is undefined', () => {
      render(<StepExecutionDetailsPanel {...defaultProps} />, { wrapper })

      expect(screen.queryByRole('link', { name: /View job in AAP/i })).not.toBeInTheDocument()
    })

    it('does not show AAP link when output has no job_url', () => {
      mockUseQuery.mockReturnValue({
        data: {
          resources: [
            {
              activity_name: 'run_aap_vm',
              input_data: {},
              output_data: { status: 'running' },
              status: 'running',
            },
          ],
        },
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(<StepExecutionDetailsPanel {...defaultProps} stepType="aap_job_template" />, { wrapper })

      expect(screen.queryByRole('link', { name: /View job in AAP/i })).not.toBeInTheDocument()
    })
  })

  describe('agentic step', () => {
    const agenticProps = {
      ...defaultProps,
      stepId: 'triage_agent',
      stepName: 'AI Agent',
      stepType: 'agentic',
    }

    const mockAgenticActivityData = {
      resources: [
        {
          activity_name: 'triage_agent',
          input_data: { prompt: 'Investigate incident' },
          output_data: {
            result: {
              content: 'Investigation complete',
              agent_trace: {
                model: 'test-model',
                total_tokens: 150,
                total_duration_ms: 5000,
                steps: [
                  {
                    type: 'reasoning',
                    timestamp: '2024-01-01T10:00:00Z',
                    content: 'Analyzing the incident logs',
                  },
                  {
                    type: 'tool_call',
                    timestamp: '2024-01-01T10:00:01Z',
                    content: 'Calling search_logs',
                    tool_name: 'search_logs',
                    tool_input: { query: 'error' },
                    call_id: 'call-0',
                  },
                  {
                    type: 'tool_result',
                    timestamp: '2024-01-01T10:00:02Z',
                    content: 'Found 47 errors',
                    tool_name: 'search_logs',
                    tool_output: 'Found 47 errors',
                    status: 'success',
                    call_id: 'call-0',
                    duration_ms: 30,
                  },
                ],
              },
            },
          },
          status: 'completed',
        },
      ],
    }

    it('renders tab bar with Input/Output and Agent steps tabs', () => {
      mockUseQuery.mockReturnValue({
        data: mockAgenticActivityData,
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(<StepExecutionDetailsPanel {...agenticProps} />, { wrapper })

      expect(screen.getByRole('tab', { name: /Input\/Output/i })).toBeInTheDocument()
      expect(screen.getByRole('tab', { name: /Agent steps/i })).toBeInTheDocument()
    })

    it('does not render tab bar for non-agentic steps', () => {
      mockUseQuery.mockReturnValue({
        data: mockActivityData,
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(<StepExecutionDetailsPanel {...defaultProps} stepType="script_python" />, { wrapper })

      expect(screen.queryByRole('tab')).not.toBeInTheDocument()
    })

    it('shows agent trace content when Agent steps tab is clicked', async () => {
      const user = userEvent.setup()
      mockUseQuery.mockReturnValue({
        data: mockAgenticActivityData,
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(<StepExecutionDetailsPanel {...agenticProps} />, { wrapper })

      await user.click(screen.getByRole('tab', { name: /Agent steps/i }))

      expect(screen.getByText('Analyzing the incident logs')).toBeInTheDocument()
    })

    it('switches back to I/O view when Input/Output tab is clicked', async () => {
      const user = userEvent.setup()
      mockUseQuery.mockReturnValue({
        data: mockAgenticActivityData,
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(<StepExecutionDetailsPanel {...agenticProps} />, { wrapper })

      await user.click(screen.getByRole('tab', { name: /Agent steps/i }))
      expect(screen.getByText('Analyzing the incident logs')).toBeInTheDocument()

      await user.click(screen.getByRole('tab', { name: /Input\/Output/i }))
      expect(screen.getByText('Parameters')).toBeInTheDocument()
      expect(screen.getByText('Output')).toBeInTheDocument()
    })

    it('shows empty state when output has no agent trace', async () => {
      const user = userEvent.setup()
      mockUseQuery.mockReturnValue({
        data: {
          resources: [
            {
              activity_name: 'triage_agent',
              input_data: { prompt: 'test' },
              output_data: { result: { content: 'done' } },
              status: 'completed',
            },
          ],
        },
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(<StepExecutionDetailsPanel {...agenticProps} />, { wrapper })

      await user.click(screen.getByRole('tab', { name: /Agent steps/i }))

      expect(screen.getByText(/No agent steps yet/i)).toBeInTheDocument()
    })

    it('defaults to Input/Output tab as selected', () => {
      mockUseQuery.mockReturnValue({
        data: mockAgenticActivityData,
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(<StepExecutionDetailsPanel {...agenticProps} />, { wrapper })

      expect(screen.getByRole('tab', { name: /Input\/Output/i, selected: true })).toBeInTheDocument()
      expect(screen.getByRole('tab', { name: /Agent steps/i, selected: false })).toBeInTheDocument()
      expect(screen.getByText('Parameters')).toBeInTheDocument()
    })

    it('renders tools used summary from agentic output_data', () => {
      mockUseQuery.mockReturnValue({
        data: {
          resources: [
            {
              activity_name: 'triage_agent',
              input_data: { prompt: 'hi' },
              output_data: {
                result: {
                  content: 'done',
                  used_tools: [
                    { name: 'search', count: 2 },
                    { name: 'fetch', count: 1 },
                  ],
                },
              },
              status: 'completed',
            },
          ],
        },
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(<StepExecutionDetailsPanel {...agenticProps} />, { wrapper })

      expect(screen.getByText('Tools used')).toBeInTheDocument()
      expect(screen.getByText('search (2), fetch (1)')).toBeInTheDocument()
    })
  })

  describe('sub-workflow node', () => {
    const subWorkflowProps = {
      stepId: 'run_child',
      stepName: 'Run Child',
      executionId: 'exec-parent-1',
      stepState: {
        activityId: 'run_child',
        status: 'completed' as const,
        startedAt: '2024-01-01T10:00:00Z',
        completedAt: '2024-01-01T10:00:02Z',
      },
      stepType: ActivityTypeEnum.SUB_WORKFLOW,
    }

    beforeEach(() => {
      mockUseQuery.mockReturnValue({
        data: {
          resources: [
            {
              activity_name: 'run_child',
              node_type: 'sub_workflow',
              status: 'completed',
              output_data: {
                workflow_id: 'wf-1',
                workflow_name: 'Child WF',
                child_execution_id: 'child-1',
                child_workflow_version: 1,
              },
              input_data: { input_parameters: { username: 'rohit' } },
            },
          ],
        },
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })
    })

    it('shows Input/Output content with a contextual child-run link and no Child activities tab', () => {
      render(<StepExecutionDetailsPanel {...subWorkflowProps} />, { wrapper })
      expect(screen.getByText('Parameters')).toBeInTheDocument()
      expect(screen.getByText('Output')).toBeInTheDocument()
      expect(screen.queryByRole('tab', { name: 'Child activities' })).not.toBeInTheDocument()
      expect(screen.queryByRole('tab')).not.toBeInTheDocument()
      expect(screen.getByRole('link', { name: /View sub-workflow run: Child WF/i })).toBeInTheDocument()
    })

    it('does not render any inline child-activity inspection UI', () => {
      render(<StepExecutionDetailsPanel {...subWorkflowProps} />, { wrapper })
      expect(screen.queryByText('Output view:')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'With child data' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Saved output' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'About output views' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /View child execution/i })).not.toBeInTheDocument()
    })

    it('shows the persisted (saved) output without injecting child-step data', () => {
      render(<StepExecutionDetailsPanel {...subWorkflowProps} />, { wrapper })
      expect(screen.getAllByText(/child_execution_id/).length).toBeGreaterThan(0)
      expect(screen.queryAllByText(/child_activities/)).toHaveLength(0)
    })

    it('links to the child execution by its id', () => {
      render(<StepExecutionDetailsPanel {...subWorkflowProps} />, { wrapper })
      expect(screen.getByRole('link', { name: /View sub-workflow run: Child WF/i })).toHaveAttribute(
        'href',
        '/executions/child-1'
      )
    })

    it('links to the running child from live runtimeMetadata while the node stays RUNNING', () => {
      mockUseQuery.mockReturnValue({
        data: {
          resources: [
            {
              activity_name: 'run_child',
              node_type: 'sub_workflow',
              status: 'running',
              output_data: null,
              input_data: { input_parameters: { username: 'rohit' } },
            },
          ],
        },
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      render(
        <StepExecutionDetailsPanel
          {...subWorkflowProps}
          stepState={{
            activityId: 'run_child',
            status: 'running',
            startedAt: '2024-01-01T10:00:00Z',
            runtimeMetadata: { child_execution_id: 'child-live', child_workflow_name: 'Live Child' },
          }}
        />,
        { wrapper }
      )

      expect(screen.getByRole('link', { name: /View sub-workflow run: Live Child/i })).toHaveAttribute(
        'href',
        '/executions/child-live'
      )
    })

    it('does not render a Child activities tab or header link for non sub-workflow steps', () => {
      render(<StepExecutionDetailsPanel {...defaultProps} stepType="script_bash" />, { wrapper })
      expect(screen.queryByRole('tab', { name: 'Child activities' })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: /View sub-workflow run/i })).not.toBeInTheDocument()
    })
  })
})
