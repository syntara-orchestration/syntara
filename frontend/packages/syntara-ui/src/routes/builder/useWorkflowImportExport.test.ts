import { renderHook, act, waitFor } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'

import type { AlertConfig } from '../../providers/alerts/AlertContext'

import { useWorkflowImportExport } from './useWorkflowImportExport'

const mockShowError = vi.fn()
const mockShowAlert = vi.fn<(alert: AlertConfig) => void>()
const mockDispatch = vi.fn()
const mockMarkDirty = vi.fn()
const mockOnPendingImport = vi.fn()
const mockDownload = vi.fn()
const mockParseWorkflowFile = vi.fn<(...args: unknown[]) => Record<string, unknown>>()
const mockValidateFileSize = vi.fn()
const mockLoadDefinition =
  vi.fn<() => { workflowDef: Record<string, unknown>; edges: unknown[]; nodePositions: Record<string, unknown> }>()
const mockBuildDefinition = vi.fn<(...args: unknown[]) => Record<string, unknown>>()
const mockReplaceWorkflowContent = vi.fn()
const mockGetState = vi.fn<() => Record<string, unknown>>()

const mockHandleVerify = vi.fn()
const mockUseWorkflowVerification = vi.fn()
const mockVerificationReturn = {
  handleVerify: mockHandleVerify,
  isVerifying: false,
  validationErrorCount: 0,
}

vi.mock('../../providers/alerts/AlertContext', () => ({
  useAlerts: () => ({ showAlert: mockShowAlert, showError: mockShowError }),
}))

vi.mock('../../stores/useWorkflowStore', () => ({
  useWorkflowStore: {
    getState: () => mockGetState(),
  },
}))

vi.mock('../../utils/apiErrors', () => ({
  getErrorMessage: (err: unknown) => (err instanceof Error ? err.message : 'Unknown error'),
}))

vi.mock('../../utils/downloadWorkflowExport', () => ({
  downloadWorkflowDefinition: (...args: unknown[]) => mockDownload(...args) as void,
  parseWorkflowFile: (...args: unknown[]) => mockParseWorkflowFile(...args),
  validateFileSize: (...args: unknown[]) => mockValidateFileSize(...args) as void,
}))

vi.mock('./useWorkflowVerification', () => ({
  useWorkflowVerification: (options: unknown) => {
    mockUseWorkflowVerification(options)
    return mockVerificationReturn
  },
}))

vi.mock('./utils/parseImportedDefinition', () => ({
  parseImportedDefinition: () => mockLoadDefinition(),
}))

vi.mock('./utils/workflowDefinitionBuilder', () => ({
  buildWorkflowDefinition: (...args: unknown[]) => mockBuildDefinition(...args),
}))

beforeEach(() => {
  vi.clearAllMocks()
  mockGetState.mockReturnValue({
    currentWorkflow: null,
    edges: [],
    replaceWorkflowContent: mockReplaceWorkflowContent,
  })
})

describe('useWorkflowImportExport', () => {
  function renderImportExportHook(
    isNew = true,
    workflowName = 'Test',
    workflowDescription = 'desc',
    extra?: { beforeVerify?: () => Promise<boolean> }
  ) {
    return renderHook(() =>
      useWorkflowImportExport({
        dispatch: mockDispatch,
        markDirty: mockMarkDirty,
        isNew,
        workflowName,
        workflowDescription,
        onPendingImport: mockOnPendingImport,
        beforeVerify: extra?.beforeVerify,
      })
    )
  }

  describe('handleExport', () => {
    it('closes kebab when no current workflow', () => {
      const { result } = renderImportExportHook()

      act(() => result.current.handleExport())

      expect(mockDispatch).toHaveBeenCalledWith({ type: 'SET_KEBAB_OPEN', payload: false })
      expect(mockDownload).not.toHaveBeenCalled()
    })

    it('exports and closes kebab on success', () => {
      mockGetState.mockReturnValue({
        currentWorkflow: {
          name: 'Test',
          description: 'desc',
          workflow: { activities: [] },
          triggers: [],
        },
        edges: [],
      })
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })

      const { result } = renderImportExportHook()

      act(() => result.current.handleExport())

      expect(mockBuildDefinition).toHaveBeenCalled()
      expect(mockDownload).toHaveBeenCalled()
      expect(mockDispatch).toHaveBeenCalledWith({ type: 'SET_KEBAB_OPEN', payload: false })
    })

    it('uses workflowName from hook options instead of stale store name', () => {
      mockGetState.mockReturnValue({
        currentWorkflow: {
          name: 'Old Stale Name',
          description: 'old description',
          workflow: { activities: [] },
          triggers: [],
        },
        edges: [],
      })
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })

      const { result } = renderImportExportHook(false, 'Renamed Workflow', 'new description')

      act(() => result.current.handleExport())

      expect(mockBuildDefinition).toHaveBeenCalledWith({
        workflowName: 'Renamed Workflow',
        workflowDescription: 'new description',
        activities: [],
        triggers: [],
        edges: [],
        nodePositions: undefined,
      })
      expect(mockDownload).toHaveBeenCalledWith(expect.anything(), 'Renamed Workflow')
    })

    it('falls back to "workflow" when workflowName is empty', () => {
      mockGetState.mockReturnValue({
        currentWorkflow: {
          name: 'Store Name',
          workflow: { activities: [] },
          triggers: [],
        },
        edges: [],
      })
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })

      const { result } = renderImportExportHook(false, '', '')

      act(() => result.current.handleExport())

      expect(mockBuildDefinition).toHaveBeenCalledWith({
        workflowName: 'workflow',
        workflowDescription: '',
        activities: [],
        triggers: [],
        edges: [],
        nodePositions: undefined,
      })
      expect(mockDownload).toHaveBeenCalledWith(expect.anything(), 'workflow')
    })

    it('shows error toast and closes kebab on failure', () => {
      mockGetState.mockReturnValue({
        currentWorkflow: {
          name: 'Test',
          workflow: { activities: [] },
          triggers: [],
        },
        edges: [],
      })
      mockBuildDefinition.mockImplementation(() => {
        throw new Error('Build failed')
      })

      const { result } = renderImportExportHook()

      act(() => result.current.handleExport())

      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Failed to export workflow',
        description: 'Build failed',
      })
      expect(mockDispatch).toHaveBeenCalledWith({ type: 'SET_KEBAB_OPEN', payload: false })
    })
  })

  describe('handleImportFile', () => {
    function createFileChangeEvent(file: File | null) {
      return {
        target: {
          files: file ? [file] : [],
          value: 'some-path',
        },
      } as unknown as React.ChangeEvent<HTMLInputElement>
    }

    it('does nothing when no file selected', () => {
      const { result } = renderImportExportHook()

      act(() => result.current.handleImportFile(createFileChangeEvent(null)))

      expect(mockValidateFileSize).not.toHaveBeenCalled()
    })

    it('imports file and dispatches name/description', async () => {
      const definition = {
        name: 'Imported',
        description: 'A workflow',
        triggers: [],
        nodes: [],
        edges: [],
      }
      mockValidateFileSize.mockReturnValue(undefined)
      mockParseWorkflowFile.mockReturnValue(definition)
      mockLoadDefinition.mockReturnValue({ workflowDef: {}, edges: [], nodePositions: {} })
      mockGetState.mockReturnValue({ replaceWorkflowContent: mockReplaceWorkflowContent })

      const file = new File([JSON.stringify(definition)], 'test.json', { type: 'application/json' })
      const { result } = renderImportExportHook()

      act(() => result.current.handleImportFile(createFileChangeEvent(file)))

      await waitFor(() => {
        expect(mockDispatch).toHaveBeenCalledWith({ type: 'SET_WORKFLOW_NAME', payload: 'Imported' })
      })
      expect(mockDispatch).toHaveBeenCalledWith({ type: 'SET_WORKFLOW_DESCRIPTION', payload: 'A workflow' })
      expect(mockMarkDirty).toHaveBeenCalled()
    })

    it('truncates name over 255 characters with toast', async () => {
      const longName = 'x'.repeat(300)
      const definition = { name: longName, triggers: [], nodes: [], edges: [] }
      mockValidateFileSize.mockReturnValue(undefined)
      mockParseWorkflowFile.mockReturnValue(definition)
      mockLoadDefinition.mockReturnValue({ workflowDef: {}, edges: [], nodePositions: {} })
      mockGetState.mockReturnValue({ replaceWorkflowContent: mockReplaceWorkflowContent })

      const file = new File(['{}'], 'test.json')
      const { result } = renderImportExportHook()

      act(() => result.current.handleImportFile(createFileChangeEvent(file)))

      await waitFor(() => {
        expect(mockDispatch).toHaveBeenCalledWith({
          type: 'SET_WORKFLOW_NAME',
          payload: 'x'.repeat(255),
        })
      })
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Import note',
        description: 'Workflow name was truncated to 255 characters',
      })
    })

    it('shows error toast on import failure', async () => {
      mockValidateFileSize.mockImplementation(() => {
        throw new Error('File is too large')
      })

      const file = new File(['{}'], 'test.json')
      const { result } = renderImportExportHook()

      act(() => result.current.handleImportFile(createFileChangeEvent(file)))

      await waitFor(() => {
        expect(mockShowError).toHaveBeenCalledWith({
          title: 'Failed to import workflow',
          description: 'File is too large',
        })
      })
    })

    it('calls onPendingImport instead of applying directly when isNew is false', async () => {
      const definition = {
        name: 'Imported',
        description: 'A workflow',
        triggers: [],
        nodes: [],
        edges: [],
      }
      mockValidateFileSize.mockReturnValue(undefined)
      mockParseWorkflowFile.mockReturnValue(definition)
      mockLoadDefinition.mockReturnValue({ workflowDef: {}, edges: [], nodePositions: {} })
      mockGetState.mockReturnValue({ replaceWorkflowContent: mockReplaceWorkflowContent })

      const file = new File([JSON.stringify(definition)], 'test.json', { type: 'application/json' })
      const { result } = renderImportExportHook(false)

      act(() => result.current.handleImportFile(createFileChangeEvent(file)))

      await waitFor(() => {
        expect(mockOnPendingImport).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'Imported',
            description: 'A workflow',
          })
        )
      })
      expect(mockReplaceWorkflowContent).not.toHaveBeenCalled()
      expect(mockMarkDirty).not.toHaveBeenCalled()
    })

    it('applies directly when isNew is true', async () => {
      const definition = {
        name: 'Imported',
        description: 'A workflow',
        triggers: [],
        nodes: [],
        edges: [],
      }
      mockValidateFileSize.mockReturnValue(undefined)
      mockParseWorkflowFile.mockReturnValue(definition)
      mockLoadDefinition.mockReturnValue({ workflowDef: {}, edges: [], nodePositions: {} })
      mockGetState.mockReturnValue({ replaceWorkflowContent: mockReplaceWorkflowContent })

      const file = new File([JSON.stringify(definition)], 'test.json', { type: 'application/json' })
      const { result } = renderImportExportHook(true)

      act(() => result.current.handleImportFile(createFileChangeEvent(file)))

      await waitFor(() => {
        expect(mockReplaceWorkflowContent).toHaveBeenCalled()
      })
      expect(mockMarkDirty).toHaveBeenCalled()
      expect(mockOnPendingImport).not.toHaveBeenCalled()
    })

    it('refuses a blocked import on a new workflow and leaves the canvas untouched', async () => {
      const definition = { name: 'Imported', description: 'A workflow', triggers: [], nodes: [], edges: [] }
      mockValidateFileSize.mockReturnValue(undefined)
      mockParseWorkflowFile.mockReturnValue(definition)
      mockLoadDefinition.mockReturnValue({ workflowDef: {}, edges: [], nodePositions: {} })
      mockGetState.mockReturnValue({ replaceWorkflowContent: mockReplaceWorkflowContent })
      const getImportRefusal = vi.fn(() => ({
        description: "This workflow includes one or more steps that your assigned policies don't allow you to write.",
        isWriteDenied: true as const,
      }))

      const file = new File([JSON.stringify(definition)], 'test.json', { type: 'application/json' })
      const { result } = renderHook(() =>
        useWorkflowImportExport({
          dispatch: mockDispatch,
          markDirty: mockMarkDirty,
          isNew: true,
          workflowName: 'wf',
          workflowDescription: '',
          onPendingImport: mockOnPendingImport,
          getImportRefusal,
        })
      )

      act(() => result.current.handleImportFile(createFileChangeEvent(file)))

      await waitFor(() => {
        expect(mockShowAlert.mock.calls[0]?.[0]).toMatchObject({
          variant: 'danger',
          autoDismiss: true,
          title: 'Cannot import as a new workflow',
          description: "This workflow includes one or more steps that your assigned policies don't allow you to write.",
          actionLinks: { props: { href: '/my-profile/permissions', children: 'Check your permissions' } },
        })
      })
      expect(getImportRefusal).toHaveBeenCalledWith(expect.objectContaining({ name: 'Imported' }))
      expect(mockReplaceWorkflowContent).not.toHaveBeenCalled()
      expect(mockDispatch).not.toHaveBeenCalled()
      expect(mockMarkDirty).not.toHaveBeenCalled()
      expect(mockOnPendingImport).not.toHaveBeenCalled()
    })
  })

  it('returns a ref for the file input', () => {
    const { result } = renderImportExportHook()

    expect(result.current.importFileRef).toBeDefined()
    expect(result.current.importFileRef.current).toBeNull()
  })

  it('delegates handleVerify and isVerifying from useWorkflowVerification', () => {
    const { result } = renderImportExportHook()

    expect(result.current.handleVerify).toBe(mockHandleVerify)
    expect(result.current.isVerifying).toBe(false)
  })

  it('passes beforeVerify to useWorkflowVerification', () => {
    const beforeVerify = vi.fn().mockResolvedValue(true)
    renderImportExportHook(true, 'Test', 'desc', { beforeVerify })

    expect(mockUseWorkflowVerification).toHaveBeenCalledWith(expect.objectContaining({ beforeVerify }))
  })
})
