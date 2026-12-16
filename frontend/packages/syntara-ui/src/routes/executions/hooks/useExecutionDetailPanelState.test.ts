import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useExecutionDetailPanelState } from './useExecutionDetailPanelState'

const mockUseExecutionApprovalPanel = vi.hoisted(() => vi.fn())
const mockUseExecutionFormPromptPanel = vi.hoisted(() => vi.fn())
const mockUseApprovalNavigation = vi.hoisted(() => vi.fn())
const mockUseExecutionDetailInteractions = vi.hoisted(() => vi.fn())

vi.mock('./useExecutionApprovalPanel', () => ({
  useExecutionApprovalPanel: mockUseExecutionApprovalPanel,
}))

vi.mock('./useExecutionFormPromptPanel', () => ({
  useExecutionFormPromptPanel: mockUseExecutionFormPromptPanel,
}))

vi.mock('./useApprovalNavigation', () => ({
  useApprovalNavigation: mockUseApprovalNavigation,
}))

vi.mock('./useExecutionDetailInteractions', () => ({
  useExecutionDetailInteractions: mockUseExecutionDetailInteractions,
}))

const baseNodeClick = {
  currentFormPrompt: { id: 'fp-1' },
  currentApproval: null,
  formPromptIndex: 0,
  navigateToFormPromptIndex: vi.fn(),
  currentIndex: 0,
  navigateToIndex: vi.fn(),
  approvals: [],
  formPrompts: [],
}

describe('useExecutionDetailPanelState', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUseExecutionApprovalPanel.mockReturnValue({ panelOpen: false })
    mockUseExecutionFormPromptPanel.mockReturnValue({ panelOpen: true })
    mockUseApprovalNavigation.mockReturnValue({})
    mockUseExecutionDetailInteractions.mockReturnValue({
      onCanvasNodeClick: vi.fn(),
      onActivityRowSelect: vi.fn(),
      toggleHistoryCard: vi.fn(),
    })
  })

  it('reports an open side panel when a form prompt panel is open', () => {
    const { result } = renderHook(() =>
      useExecutionDetailPanelState({
        executionId: 'exec-1',
        searchParams: '',
        execution: undefined,
        workflow: undefined,
        historyCardOpen: false,
        navigate: vi.fn(),
        nodeClick: baseNodeClick as never,
      })
    )

    expect(result.current.hasOpenExecutionSidePanel).toBe(true)
  })

  it('reports a closed side panel when neither panel is open', () => {
    mockUseExecutionFormPromptPanel.mockReturnValue({ panelOpen: false })

    const { result } = renderHook(() =>
      useExecutionDetailPanelState({
        executionId: 'exec-1',
        searchParams: '',
        execution: undefined,
        workflow: undefined,
        historyCardOpen: false,
        navigate: vi.fn(),
        nodeClick: { ...baseNodeClick, currentFormPrompt: null } as never,
      })
    )

    expect(result.current.hasOpenExecutionSidePanel).toBe(false)
  })
})
