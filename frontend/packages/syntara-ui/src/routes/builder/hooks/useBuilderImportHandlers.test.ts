/** Reproduces missing error feedback when importing a workflow with an overlong step name. */
import { ActivityTypeEnum } from '@syntara/contracts'
import { renderHook, act } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'

import type { PendingImportData } from '../useWorkflowImportExport'

import { useBuilderImportHandlers, type UseBuilderImportHandlersParams } from './useBuilderImportHandlers'

const mockReplaceWorkflowContent = vi.fn()

vi.mock('../../../stores/useWorkflowStore', () => ({
  useWorkflowStore: {
    getState: () => ({ replaceWorkflowContent: mockReplaceWorkflowContent }),
  },
}))

vi.mock('../../../utils/apiErrors', () => ({
  getErrorMessage: (err: unknown) => (err instanceof Error ? err.message : 'Unknown error'),
}))

const mockPendingImport = {
  workflowDef: {
    name: 'Imported Workflow',
    schema_version: '2.1.0' as const,
    workflow: { activities: [] },
    triggers: [],
  },
  edges: [],
  nodePositions: {},
  name: 'Imported Workflow',
  description: 'A test workflow',
} satisfies PendingImportData

function createImportWithStepName(name: string): PendingImportData {
  return {
    ...mockPendingImport,
    workflowDef: {
      ...mockPendingImport.workflowDef,
      workflow: {
        activities: [{ id: 'step-1', type: ActivityTypeEnum.SCRIPT_PYTHON, name, parameters: { code: 'print(1)' } }],
      },
    },
  }
}

function createParams(overrides: Partial<UseBuilderImportHandlersParams> = {}): UseBuilderImportHandlersParams {
  return {
    dispatch: vi.fn(),
    markDirty: vi.fn(),
    selectedProject: { id: 'proj-1' },
    createWorkflow: vi.fn(),
    setLocation: vi.fn(),
    showAlert: vi.fn(),
    showSuccess: vi.fn(),
    showError: vi.fn(),
    showInfo: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('useBuilderImportHandlers', () => {
  describe('handleImportCurrent', () => {
    it('does nothing when pendingImport is null', () => {
      const params = createParams()
      const { result } = renderHook(() => useBuilderImportHandlers(params, null, vi.fn()))

      act(() => result.current.handleImportCurrent())

      expect(mockReplaceWorkflowContent).not.toHaveBeenCalled()
    })

    it('applies import to canvas and clears pending state', () => {
      const params = createParams()
      const setPendingImport = vi.fn()
      const { result } = renderHook(() => useBuilderImportHandlers(params, mockPendingImport, setPendingImport))

      act(() => result.current.handleImportCurrent())

      expect(mockReplaceWorkflowContent).toHaveBeenCalled()
      expect(params.markDirty).toHaveBeenCalled()
      expect(setPendingImport).toHaveBeenCalledWith(null)
    })

    it('refuses the import and applies nothing when getImportRefusal returns a message', () => {
      const description = 'Step-type permissions are unavailable.'
      const getImportRefusal = vi.fn(() => ({ description }))
      const params = createParams({ getImportRefusal })
      const setPendingImport = vi.fn()
      const { result } = renderHook(() => useBuilderImportHandlers(params, mockPendingImport, setPendingImport))

      act(() => result.current.handleImportCurrent())

      expect(getImportRefusal).toHaveBeenCalledWith(mockPendingImport)
      expect(params.showError).toHaveBeenCalledWith({
        title: 'Cannot import into this workflow',
        description,
      })
      expect(result.current.stepTypeDenial).toBeUndefined()
      expect(mockReplaceWorkflowContent).not.toHaveBeenCalled()
      expect(params.markDirty).not.toHaveBeenCalled()
      expect(setPendingImport).not.toHaveBeenCalled()
    })

    it('applies the import when getImportRefusal allows it', () => {
      const getImportRefusal = vi.fn(() => null)
      const params = createParams({ getImportRefusal })
      const setPendingImport = vi.fn()
      const { result } = renderHook(() => useBuilderImportHandlers(params, mockPendingImport, setPendingImport))

      act(() => result.current.handleImportCurrent())

      expect(params.showError).not.toHaveBeenCalled()
      expect(mockReplaceWorkflowContent).toHaveBeenCalled()
      expect(setPendingImport).toHaveBeenCalledWith(null)
    })
  })

  describe('handleImportNew', () => {
    it('shows a step-name validation error without throwing when the imported name exceeds 255 characters', () => {
      const params = createParams()
      const setPendingImport = vi.fn()
      const pendingImport = createImportWithStepName('s'.repeat(256))
      const { result } = renderHook(() => useBuilderImportHandlers(params, pendingImport, setPendingImport))

      act(() => result.current.handleImportNew())

      expect(params.createWorkflow).not.toHaveBeenCalled()
      expect(params.setLocation).not.toHaveBeenCalled()
      expect(params.dispatch).not.toHaveBeenCalled()
      expect(params.markDirty).not.toHaveBeenCalled()
      expect(mockReplaceWorkflowContent).not.toHaveBeenCalled()
      expect(setPendingImport).not.toHaveBeenCalled()
      expect(params.showSuccess).not.toHaveBeenCalled()
      expect(params.showAlert).not.toHaveBeenCalled()
      expect(params.showInfo).not.toHaveBeenCalled()
      expect(params.showError).toHaveBeenCalledOnce()
      const errorAlert = vi.mocked(params.showError).mock.calls[0][0]
      expect(errorAlert.title).toBe('Import failed')
      expect(errorAlert.description).toMatch(/step name.*exceeds 255 characters/i)
    })

    it('imports a step name at the 255-character limit unchanged', () => {
      const params = createParams()
      const setPendingImport = vi.fn()
      const stepName = 's'.repeat(255)
      const pendingImport = createImportWithStepName(stepName)
      const { result } = renderHook(() => useBuilderImportHandlers(params, pendingImport, setPendingImport))

      act(() => result.current.handleImportNew())

      expect(params.createWorkflow).toHaveBeenCalledOnce()
      expect(vi.mocked(params.createWorkflow).mock.calls[0][0].body).toEqual({
        name: 'Imported Workflow',
        description: 'A test workflow',
        project_id: 'proj-1',
        is_import: true,
        workflow_definition: {
          schema_version: '2.1.0',
          name: 'Imported Workflow',
          description: 'A test workflow',
          triggers: [],
          nodes: [
            { id: 'step-1', type: ActivityTypeEnum.SCRIPT_PYTHON, name: stepName, parameters: { code: 'print(1)' } },
          ],
          edges: [],
        },
      })
      expect(params.showError).not.toHaveBeenCalled()
      expect(setPendingImport).not.toHaveBeenCalled()
      expect(params.setLocation).not.toHaveBeenCalled()
    })

    it('does nothing when pendingImport is null', () => {
      const params = createParams()
      const { result } = renderHook(() => useBuilderImportHandlers(params, null, vi.fn()))

      act(() => result.current.handleImportNew())

      expect(params.createWorkflow).not.toHaveBeenCalled()
    })

    it('shows error when no project is selected', () => {
      const params = createParams({ selectedProject: null })
      const { result } = renderHook(() => useBuilderImportHandlers(params, mockPendingImport, vi.fn()))

      act(() => result.current.handleImportNew())

      expect(params.showError).toHaveBeenCalledWith({
        title: 'Project required',
        description: 'Select a project to import this workflow.',
      })
      expect(params.createWorkflow).not.toHaveBeenCalled()
    })

    it('calls createWorkflow with correct payload including is_import', () => {
      const params = createParams()
      const { result } = renderHook(() => useBuilderImportHandlers(params, mockPendingImport, vi.fn()))

      act(() => result.current.handleImportNew())

      expect(params.createWorkflow).toHaveBeenCalledOnce()
      const body = vi.mocked(params.createWorkflow).mock.calls[0][0].body
      expect(body).toMatchObject({
        name: 'Imported Workflow',
        description: 'A test workflow',
        project_id: 'proj-1',
        is_import: true,
      })
    })

    it('uses fallback name when import has no name', () => {
      const params = createParams()
      const noNameImport = { ...mockPendingImport, name: '' }
      const { result } = renderHook(() => useBuilderImportHandlers(params, noNameImport, vi.fn()))

      act(() => result.current.handleImportNew())

      expect(params.createWorkflow).toHaveBeenCalledOnce()
      const body = vi.mocked(params.createWorkflow).mock.calls[0][0].body
      expect(body).toMatchObject({ name: 'imported-workflow' })
    })

    it('navigates and shows success on create success', () => {
      const params = createParams()
      const setPendingImport = vi.fn()
      const { result } = renderHook(() => useBuilderImportHandlers(params, mockPendingImport, setPendingImport))

      act(() => result.current.handleImportNew())

      const createCall = vi.mocked(params.createWorkflow).mock.calls[0]
      const onSuccess = createCall[1]?.onSuccess as (data: { id: string }) => void
      act(() => onSuccess({ id: 'new-wf-1' }))

      expect(setPendingImport).toHaveBeenCalledWith(null)
      expect(params.showSuccess).toHaveBeenCalledWith({
        title: 'Workflow imported',
        description: 'Created "Imported Workflow"',
      })
      expect(params.showAlert).not.toHaveBeenCalled()
      expect(params.setLocation).toHaveBeenCalledWith('/workflow-builder/new-wf-1')
    })

    it('shows persistent warning alert when import has validation warnings', () => {
      const params = createParams()
      const setPendingImport = vi.fn()
      const { result } = renderHook(() => useBuilderImportHandlers(params, mockPendingImport, setPendingImport))

      act(() => result.current.handleImportNew())

      const createCall = vi.mocked(params.createWorkflow).mock.calls[0]
      const onSuccess = createCall[1]?.onSuccess as (data: Record<string, unknown>) => void
      act(() =>
        onSuccess({
          id: 'new-wf-2',
          validation_result: {
            warning_count: 1,
            findings: [{ severity: 'warning', category: 'invalid_reference', message: 'LLM model was removed' }],
          },
        })
      )

      expect(params.showAlert).toHaveBeenCalledWith({
        variant: 'warning',
        autoDismiss: false,
        title: 'Workflow imported with warnings',
        description: 'LLM model was removed',
      })
      expect(params.showSuccess).not.toHaveBeenCalled()
      expect(params.setLocation).toHaveBeenCalledWith('/workflow-builder/new-wf-2')
    })

    it('shows error on create failure', () => {
      const params = createParams()
      const { result } = renderHook(() => useBuilderImportHandlers(params, mockPendingImport, vi.fn()))

      act(() => result.current.handleImportNew())

      const createCall = vi.mocked(params.createWorkflow).mock.calls[0]
      const onError = createCall[1]?.onError as (error: unknown) => void
      act(() => onError(new Error('Network failure')))

      expect(params.showError).toHaveBeenCalledWith({
        title: 'Import failed',
        description: 'Network failure',
      })
    })

    it('uses the current-workflow refusal copy when the server denies the same import', () => {
      const description =
        "This workflow includes one or more steps that your assigned policies don't allow you to write in this project."
      const params = createParams({ getImportRefusal: () => ({ description, isWriteDenied: true }) })
      const { result } = renderHook(() => useBuilderImportHandlers(params, mockPendingImport, vi.fn()))

      act(() => result.current.handleImportCurrent())
      expect(result.current.stepTypeDenial).toEqual({
        title: 'Cannot import into this workflow',
        description,
        isWriteDenied: true,
      })

      act(() => result.current.handleImportNew())
      expect(result.current.stepTypeDenial).toBeUndefined()
      const createCall = vi.mocked(params.createWorkflow).mock.calls[0]
      const onError = createCall[1]?.onError as (error: unknown) => void
      act(() => onError({ data: { code: 'NODE_KIND_WRITE_DENIED', is_project_scoped: true } }))

      expect(result.current.stepTypeDenial).toEqual({
        title: 'Cannot import as a new workflow',
        description,
        isWriteDenied: true,
      })
      expect(params.showError).not.toHaveBeenCalled()
      expect(mockReplaceWorkflowContent).not.toHaveBeenCalled()
      expect(params.setLocation).not.toHaveBeenCalled()
    })
  })

  describe('clearPendingImport', () => {
    it('sets pending import to null', () => {
      const setPendingImport = vi.fn()
      const { result } = renderHook(() => useBuilderImportHandlers(createParams(), mockPendingImport, setPendingImport))

      act(() => result.current.clearPendingImport())

      expect(setPendingImport).toHaveBeenCalledWith(null)
    })
  })
})
