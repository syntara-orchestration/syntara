import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { StepEditorPanelColumns } from './StepEditorPanelColumns'

let inputPanelMountCount = 0

vi.mock('./InputPanel', () => ({
  InputPanel: () => {
    inputPanelMountCount += 1
    return <div role="region" aria-label="Input panel mock" />
  },
}))

vi.mock('./OutputPanel', () => ({
  OutputPanel: () => <div role="region" aria-label="Output panel mock" />,
}))

function renderColumns(
  overrides: Partial<Parameters<typeof StepEditorPanelColumns>[0]> = {}
): ReturnType<typeof render> {
  const containerRef = createRef<HTMLDivElement>()
  const defaults: Parameters<typeof StepEditorPanelColumns>[0] = {
    showInputPanel: true,
    mountInputSection: true,
    mountParamsSection: true,
    mountOutputSection: true,
    isInputSectionVisible: true,
    isParamsSectionVisible: true,
    isOutputSectionVisible: true,
    showInputParamsDivider: true,
    showParamsOutputDivider: true,
    isStepEditorPanelLayoutEnabled: true,
    isSplitLayout: true,
    widths: [33.3, 33.3, 33.4],
    paramsIndex: 1,
    outputIndex: 2,
    safeNodeId: 'node-1',
    inputData: null,
    outputData: null,
    parametersContent: <div>Parameters content</div>,
    handleResize: vi.fn(),
    handleResizeEnd: vi.fn(),
    containerRef,
    showPreviousArrow: false,
    showNextArrow: false,
  }

  return render(<StepEditorPanelColumns {...defaults} {...overrides} />)
}

describe('StepEditorPanelColumns', () => {
  it('remounts InputPanel when the selected step changes so JSON find state resets', () => {
    inputPanelMountCount = 0
    const { rerender } = renderColumns({ safeNodeId: 'step-a' })
    const mountsAfterFirst = inputPanelMountCount

    const containerRef = createRef<HTMLDivElement>()
    rerender(
      <StepEditorPanelColumns
        showInputPanel
        mountInputSection
        mountParamsSection
        mountOutputSection
        isInputSectionVisible
        isParamsSectionVisible
        isOutputSectionVisible
        showInputParamsDivider
        showParamsOutputDivider
        isStepEditorPanelLayoutEnabled
        isSplitLayout
        widths={[33.3, 33.3, 33.4]}
        paramsIndex={1}
        outputIndex={2}
        safeNodeId="step-b"
        inputData={null}
        outputData={null}
        parametersContent={<div>Parameters content</div>}
        handleResize={vi.fn()}
        handleResizeEnd={vi.fn()}
        containerRef={containerRef}
        showPreviousArrow={false}
        showNextArrow={false}
      />
    )

    expect(inputPanelMountCount).toBeGreaterThan(mountsAfterFirst)
  })

  it('renders resize dividers when panel layout is enabled in split mode', () => {
    renderColumns()

    const inputParamsDivider = screen.getByRole('separator', { name: 'Resize input and parameters panels' })
    expect(inputParamsDivider).toBeInTheDocument()
    expect(inputParamsDivider).toHaveAttribute('aria-valuemax', '52')
    expect(screen.getByRole('separator', { name: 'Resize parameters and output panels' })).toBeInTheDocument()
  })

  it('hides dividers when a section is expanded', () => {
    renderColumns({
      isSplitLayout: false,
      showInputParamsDivider: false,
      showParamsOutputDivider: false,
      isInputSectionVisible: true,
      isParamsSectionVisible: false,
      isOutputSectionVisible: false,
    })

    expect(screen.queryByRole('separator', { name: 'Resize input and parameters panels' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Input panel mock')).toBeVisible()
    expect(screen.getByText('Parameters content')).not.toBeVisible()
  })

  it('invokes resize handlers from divider keyboard interaction', async () => {
    const user = userEvent.setup()
    const handleResize = vi.fn()
    const handleResizeEnd = vi.fn()

    renderColumns({ handleResize, handleResizeEnd })

    const divider = screen.getByRole('separator', { name: 'Resize input and parameters panels' })
    divider.focus()
    await user.keyboard('{ArrowRight}')

    expect(handleResize).toHaveBeenCalled()
    expect(handleResizeEnd).toHaveBeenCalled()
  })

  it('has no accessibility violations in split layout', async () => {
    const { container } = renderColumns()
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })
})
