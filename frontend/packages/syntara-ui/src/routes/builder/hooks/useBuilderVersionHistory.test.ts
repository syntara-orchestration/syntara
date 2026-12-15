import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, act } from '@testing-library/react'
import { createElement } from 'react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useBuilderVersionHistory } from './useBuilderVersionHistory'
import { useVersionHistory } from './useVersionHistory'

// A minimal reactive canvas, so a load re-renders the hook as the real store does.
const mockCanvas = {
  currentWorkflow: null as unknown,
  listeners: new Set<() => void>(),
  subscribe: (listener: () => void) => {
    mockCanvas.listeners.add(listener)
    return () => mockCanvas.listeners.delete(listener)
  },
  set(workflow: unknown) {
    mockCanvas.currentWorkflow = workflow
    mockCanvas.listeners.forEach((listener) => listener())
  },
}
const mockLoadWorkflowWithEdges = vi.fn((workflow: unknown) => mockCanvas.set(workflow))
const mockMarkClean = vi.fn()
const mockRestoreMutate = vi.fn()
const mockRefetch = vi.fn().mockResolvedValue({})
const restoreTarget = { dateTime: '2026-05-19T14:30:00.000Z', definition: { nodes: [], triggers: [] } }

const mockVersions = [
  { version: 2, status: 'draft', workflow_definition: { name: 'v2' } },
  { version: 1, status: 'published', workflow_definition: { name: 'v1' } },
]

vi.mock('../../../stores/useWorkflowStore', async () => {
  const { useSyncExternalStore } = await import('react')
  return {
    useWorkflowStore: () => ({
      currentWorkflow: useSyncExternalStore(mockCanvas.subscribe, () => mockCanvas.currentWorkflow),
      loadWorkflowWithEdges: mockLoadWorkflowWithEdges,
      markClean: mockMarkClean,
    }),
  }
})

vi.mock('./useVersionHistory', () => ({
  useVersionHistory: vi.fn(() => ({
    filteredVersions: mockVersions,
    statusFilter: null,
    setStatusFilter: vi.fn(),
    exportVersion: vi.fn(),
    openInNewWindow: vi.fn(),
    publishVersion: vi.fn(),
    restoreMutation: { mutate: mockRestoreMutate, isPending: false },
    versionsQuery: { refetch: mockRefetch },
    paginationFooterProps: {
      page: 1,
      perPage: 20,
      total: null,
      hasNext: false,
      onPrev: vi.fn(),
      onNext: vi.fn(),
      onPerPageChange: vi.fn(),
    },
  })),
}))

const mockViewedVersionData = {
  created_at: '2026-05-19T14:30:00.000Z',
  change_description: 'Bug fix',
  name: 'Release 1.0',
  workflow_definition: {
    schema_version: '2.0.0',
    name: 'test',
    triggers: [],
    nodes: [],
    edges: [],
  },
}
type ViewedVersionQueryResult = { data?: Record<string, unknown>; isLoading?: boolean; isError?: boolean }
let mockViewedVersionQuery: ((version: number) => ViewedVersionQueryResult) | null = null

vi.mock('../../../client', () => ({
  workflowClient: {
    useQuery: vi.fn((_method: string, _path: string, params: unknown, opts: { enabled: boolean }) => {
      if (mockViewedVersionQuery && opts.enabled) {
        return mockViewedVersionQuery((params as { params: { path: { version: number } } }).params.path.version)
      }
      return { data: opts.enabled ? mockViewedVersionData : undefined }
    }),
  },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

vi.mock('../utils/processExistingWorkflow', () => ({
  convertV2Definition: () => ({
    flattenedActivities: [],
    edges: [],
    triggers: [],
  }),
  parseNodePositions: () => ({}),
}))

function makeWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }
}

function createDefaultParams() {
  return {
    workflowId: 'wf-1' as string | null,
    isNew: false,
    workflow: {
      name: 'test-workflow',
      version: {
        workflow_definition: {
          schema_version: '2.1.0' as const,
          name: 'current',
          triggers: [],
          nodes: [],
          edges: [],
        },
      },
    } as unknown as Parameters<typeof useBuilderVersionHistory>[0]['workflow'],
    viewingVersion: null as number | null,
    dispatch: vi.fn(),
    showSuccess: vi.fn(),
    showError: vi.fn(),
    searchParams: new URLSearchParams(),
    setSearchParams: vi.fn(),
  }
}

describe('useBuilderVersionHistory', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    vi.clearAllMocks()
    mockViewedVersionQuery = null
    mockCanvas.currentWorkflow = null
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })

  it('leaves the historical view after loading a corrected publication before updating the baseline', () => {
    const params = createDefaultParams()
    const onVersionUpdated = vi.fn()
    params.viewingVersion = 2
    params.searchParams.set('version', '2')
    renderHook(() => useBuilderVersionHistory({ ...params, onVersionUpdated }), { wrapper: makeWrapper(queryClient) })
    act(() => vi.mocked(useVersionHistory).mock.calls[0]?.[0].onVersionUpdated?.(3))
    expect(params.dispatch).toHaveBeenCalledWith({ type: 'EXIT_VERSION_VIEW' })
    expect(params.setSearchParams).toHaveBeenCalledWith(new URLSearchParams())
    expect(onVersionUpdated).toHaveBeenCalledWith(3)
  })

  it('returns filtered versions from useVersionHistory', () => {
    const params = createDefaultParams()
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.filteredVersions).toEqual(mockVersions)
  })

  it('exposes paginationFooterProps from useVersionHistory', () => {
    const params = createDefaultParams()
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.paginationFooterProps).toEqual(
      expect.objectContaining({
        page: 1,
        perPage: 20,
        hasNext: false,
      })
    )
  })

  it('returns isViewingVersion false when viewingVersion is null', () => {
    const params = createDefaultParams()
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.isViewingVersion).toBe(false)
  })

  it('returns isViewingVersion true when viewingVersion is set', () => {
    const params = createDefaultParams()
    params.viewingVersion = 2
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.isViewingVersion).toBe(true)
  })

  it('returns viewed version date when viewing a version', () => {
    const params = createDefaultParams()
    params.viewingVersion = 2
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.viewedVersionDate).toBe('2026-05-19T14:30:00.000Z')
  })

  it('returns viewed version description when viewing a version', () => {
    const params = createDefaultParams()
    params.viewingVersion = 2
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.viewedVersionDescription).toBe('Bug fix')
  })

  it('returns viewed version publish name when viewing a version', () => {
    const params = createDefaultParams()
    params.viewingVersion = 2
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.viewedVersionName).toBe('Release 1.0')
  })

  it('loads version definition into store when viewing a version', () => {
    const params = createDefaultParams()
    params.viewingVersion = 2
    renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(mockLoadWorkflowWithEdges).toHaveBeenCalled()
  })

  describe('isVersionViewPending', () => {
    const versionData = new Map<number, Record<string, unknown>>()
    function storedVersion(version: number): ViewedVersionQueryResult {
      if (!versionData.has(version)) {
        versionData.set(version, {
          created_at: '2026-05-19T14:30:00.000Z',
          workflow_definition: { schema_version: '2.0.0', name: `v${version}`, triggers: [], nodes: [], edges: [] },
        })
      }
      return { data: versionData.get(version), isLoading: false, isError: false }
    }

    function renderRecordingPending(viewingVersion: number | null) {
      const renders: { version: number | null; pending: boolean; loads: number }[] = []
      const view = renderHook(
        (props: { viewingVersion: number | null }) => {
          const result = useBuilderVersionHistory({ ...createDefaultParams(), viewingVersion: props.viewingVersion })
          renders.push({
            version: props.viewingVersion,
            pending: result.isVersionViewPending,
            loads: mockLoadWorkflowWithEdges.mock.calls.length,
          })
          return result
        },
        { initialProps: { viewingVersion }, wrapper: makeWrapper(queryClient) }
      )
      return { ...view, renders }
    }

    beforeEach(() => {
      versionData.clear()
      mockViewedVersionQuery = storedVersion
    })

    it('stays pending until the fetched version is loaded onto the canvas', () => {
      const { result, renders } = renderRecordingPending(1)

      const beforeLoad = renders.filter((render) => render.loads === 0)
      expect(beforeLoad.length).toBeGreaterThan(0)
      expect(beforeLoad.every((render) => render.pending)).toBe(true)
      expect(mockLoadWorkflowWithEdges).toHaveBeenCalledTimes(1)
      expect(result.current.isVersionViewPending).toBe(false)
    })

    it('stays pending after switching versions until the new version is loaded', () => {
      const { result, renders, rerender } = renderRecordingPending(1)
      expect(result.current.isVersionViewPending).toBe(false)

      rerender({ viewingVersion: 2 })

      const beforeLoad = renders.filter((render) => render.version === 2 && render.loads < 2)
      expect(beforeLoad.length).toBeGreaterThan(0)
      expect(beforeLoad.every((render) => render.pending)).toBe(true)
      expect(mockLoadWorkflowWithEdges).toHaveBeenCalledTimes(2)
      expect(result.current.isVersionViewPending).toBe(false)
    })

    it('stays pending when returning to an already fetched version until it is loaded again', () => {
      const { result, renders, rerender } = renderRecordingPending(1)
      rerender({ viewingVersion: null })
      expect(result.current.isVersionViewPending).toBe(false)
      const rendersBeforeReturn = renders.length

      rerender({ viewingVersion: 1 })

      const beforeLoad = renders.slice(rendersBeforeReturn).filter((render) => render.loads < 2)
      expect(beforeLoad.length).toBeGreaterThan(0)
      expect(beforeLoad.every((render) => render.pending)).toBe(true)
      expect(result.current.isVersionViewPending).toBe(false)
    })

    it('stays pending while the version fails to load, and clears once a retry loads it', () => {
      mockViewedVersionQuery = () => ({ data: undefined, isLoading: false, isError: true })
      const { result, rerender } = renderRecordingPending(1)

      expect(mockLoadWorkflowWithEdges).not.toHaveBeenCalled()
      expect(result.current.isVersionViewPending).toBe(true)

      mockViewedVersionQuery = storedVersion
      rerender({ viewingVersion: 1 })

      expect(mockLoadWorkflowWithEdges).toHaveBeenCalledTimes(1)
      expect(result.current.isVersionViewPending).toBe(false)
    })

    it('is not pending outside version view', () => {
      const { result } = renderRecordingPending(null)

      expect(result.current.isVersionViewPending).toBe(false)
    })
  })

  describe('handleExitVersionView', () => {
    it('dispatches EXIT_VERSION_VIEW and SET_VERSION_HISTORY_OPEN', () => {
      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.handleExitVersionView()
      })

      expect(params.dispatch).toHaveBeenCalledWith({ type: 'EXIT_VERSION_VIEW' })
      expect(params.dispatch).toHaveBeenCalledWith({ type: 'SET_VERSION_HISTORY_OPEN', payload: false })
    })

    it('reloads current workflow definition into store', () => {
      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.handleExitVersionView()
      })

      expect(mockLoadWorkflowWithEdges).toHaveBeenCalled()
    })

    it('handles exit when workflow has no version definition', () => {
      const params = createDefaultParams()
      params.workflow = { name: 'test' } as unknown as Parameters<typeof useBuilderVersionHistory>[0]['workflow']
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      mockLoadWorkflowWithEdges.mockClear()
      act(() => {
        result.current.handleExitVersionView()
      })

      expect(params.dispatch).toHaveBeenCalledWith({ type: 'EXIT_VERSION_VIEW' })
      expect(mockLoadWorkflowWithEdges).not.toHaveBeenCalled()
    })

    it('handles exit when workflow is undefined', () => {
      const params = createDefaultParams()
      params.workflow = undefined
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      mockLoadWorkflowWithEdges.mockClear()
      act(() => {
        result.current.handleExitVersionView()
      })

      expect(params.dispatch).toHaveBeenCalledWith({ type: 'EXIT_VERSION_VIEW' })
      expect(mockLoadWorkflowWithEdges).not.toHaveBeenCalled()
    })

    it('dispatches expandAll event when expandAllEvent is provided', () => {
      const expandAllEvent = new EventTarget()
      const dispatchSpy = vi.spyOn(expandAllEvent, 'dispatchEvent')
      const params = { ...createDefaultParams(), expandAllEvent }

      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.handleExitVersionView()
      })

      expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'expandAll' }))
    })
  })

  describe('handleConfirmRestore', () => {
    it('does nothing when restore dialog has no item', () => {
      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.handleConfirmRestore()
      })

      expect(mockRestoreMutate).not.toHaveBeenCalled()
    })

    it('does nothing when workflowId is null', () => {
      const params = createDefaultParams()
      params.workflowId = null
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.restoreDialog.open({ ...restoreTarget, version: 1 })
      })

      act(() => {
        result.current.handleConfirmRestore()
      })

      expect(mockRestoreMutate).not.toHaveBeenCalled()
    })

    it('calls restore mutation when dialog has item and workflowId is set', () => {
      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.restoreDialog.open({ ...restoreTarget, version: 2 })
      })

      act(() => {
        result.current.handleConfirmRestore()
      })

      expect(mockRestoreMutate).toHaveBeenCalledWith(
        { params: { path: { workflow_id: 'wf-1', version: 2 } } },
        expect.objectContaining({
          onSuccess: expect.any(Function) as unknown,
          onError: expect.any(Function) as unknown,
        })
      )
    })

    it('shows success alert and dispatches EXIT_VERSION_VIEW on restore success', () => {
      mockRestoreMutate.mockImplementation((_params: unknown, callbacks?: { onSuccess?: (data: unknown) => void }) => {
        callbacks?.onSuccess?.({ version: { workflow_definition: { name: 'restored' } } })
      })

      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.restoreDialog.open({ ...restoreTarget, version: 2 })
      })

      act(() => {
        result.current.handleConfirmRestore()
      })

      expect(params.showSuccess).toHaveBeenCalledWith({
        title: 'Version restored',
        description: 'Restored from version 2',
      })
      expect(params.dispatch).toHaveBeenCalledWith({ type: 'EXIT_VERSION_VIEW' })
    })

    it('skips loading definition into store when restore response has no workflow_definition', () => {
      mockRestoreMutate.mockImplementation((_params: unknown, callbacks?: { onSuccess?: (data: unknown) => void }) => {
        callbacks?.onSuccess?.({ version: {} })
      })
      mockLoadWorkflowWithEdges.mockClear()

      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.restoreDialog.open({ ...restoreTarget, version: 2 })
      })

      const callCountBefore = mockLoadWorkflowWithEdges.mock.calls.length
      act(() => {
        result.current.handleConfirmRestore()
      })

      expect(mockLoadWorkflowWithEdges.mock.calls.length).toBe(callCountBefore)
      expect(params.showSuccess).toHaveBeenCalled()
    })

    it('shows error alert on restore failure', () => {
      mockRestoreMutate.mockImplementation((_params: unknown, callbacks?: { onError?: () => void }) => {
        callbacks?.onError?.()
      })

      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.restoreDialog.open({ ...restoreTarget, version: 2 })
      })

      act(() => {
        result.current.handleConfirmRestore()
      })

      expect(params.showError).toHaveBeenCalledWith({
        title: 'Failed to restore version',
        description: 'An unexpected error occurred',
      })
    })

    it('shows blocked step types and keeps the restore dialog open when permission is denied', () => {
      mockRestoreMutate.mockImplementation((_params: unknown, callbacks?: { onError?: (error: unknown) => void }) => {
        callbacks?.onError?.({
          cause: {
            code: 'NODE_KIND_WRITE_DENIED',
            detail: "You can't restore workflow version: Script (write denied).",
            blocked_step_types: [{ kind: 'script_bash', label: 'Script', reason: 'explicit_deny' }],
          },
        })
      })
      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => result.current.restoreDialog.open({ ...restoreTarget, version: 1 }))
      act(() => result.current.handleConfirmRestore())

      expect(params.showError).toHaveBeenCalledWith({
        title: 'Failed to restore version',
        description: "This workflow includes Script steps, but your assigned policies don't allow you to write them.",
      })
      expect(result.current.restoreDialog.isOpen).toBe(true)
      expect(params.showSuccess).not.toHaveBeenCalled()
    })
  })

  it('returns viewedVersionStatus from the viewed version query', () => {
    const params = createDefaultParams()
    params.viewingVersion = 2
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.viewedVersionStatus).toBeDefined()
  })

  it('returns null viewedVersionStatus when not viewing a version', () => {
    const params = createDefaultParams()
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.viewedVersionStatus).toBeNull()
  })

  it('exposes versionsQuery for external refetch', () => {
    const params = createDefaultParams()
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.versionsQuery).toBeDefined()
    expect(result.current.versionsQuery.refetch).toBeDefined()
  })

  it('exposes publishVersion from useVersionHistory', () => {
    const params = createDefaultParams()
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.publishVersion).toBeDefined()
    expect(typeof result.current.publishVersion).toBe('function')
  })

  it('does not dispatch expandAll when expandAllEvent is not provided in exit', () => {
    const params = createDefaultParams()
    delete (params as Record<string, unknown>).expandAllEvent
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.handleExitVersionView()
    })

    expect(params.dispatch).toHaveBeenCalledWith({ type: 'EXIT_VERSION_VIEW' })
  })

  it('clears version URL param on handleExitVersionView', () => {
    const setSearchParams = vi.fn()
    const params = createDefaultParams()
    params.setSearchParams = setSearchParams
    params.searchParams = new URLSearchParams('version=2')
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.handleExitVersionView()
    })

    expect(setSearchParams).toHaveBeenCalled()
    const calledParams = setSearchParams.mock.calls[0][0] as URLSearchParams
    expect(calledParams.has('version')).toBe(false)
  })

  it('exposes restoreMutation for loading state', () => {
    const params = createDefaultParams()
    const { result } = renderHook(() => useBuilderVersionHistory(params), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.restoreMutation).toBeDefined()
    expect(result.current.restoreMutation.isPending).toBe(false)
  })

  describe('restoreDialogTitle', () => {
    it('returns empty string when no dialog item', () => {
      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      expect(result.current.restoreDialogTitle).toBe('')
    })

    it('returns formatted title when dialog item is set', () => {
      const params = createDefaultParams()
      const { result } = renderHook(() => useBuilderVersionHistory(params), {
        wrapper: makeWrapper(queryClient),
      })

      act(() => {
        result.current.restoreDialog.open({ ...restoreTarget, version: 1 })
      })

      expect(result.current.restoreDialogTitle).toContain('Restore version from')
    })
  })
})
