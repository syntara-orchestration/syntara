import { Panel, PanelMain, PanelMainBody } from '@patternfly/react-core'
import type { ReactNode } from 'react'

import { ResizableColumnDivider } from '../../../components/ResizableColumnDivider'
import type { WorkflowMetadata } from '../types/workflowMetadata'

import { getResizablePanelPairBounds } from './hooks/useResizablePanels'
import { InputPanel } from './InputPanel'
import { OutputPanel } from './OutputPanel'
import styles from './StepEditorPanelBody.module.css'
import { getStepEditorPanelSlotStyle } from './stepEditorPanelSlotStyle'

type StepEditorPanelColumnsProps = {
  showInputPanel: boolean
  mountInputSection: boolean
  mountParamsSection: boolean
  mountOutputSection: boolean
  isInputSectionVisible: boolean
  isParamsSectionVisible: boolean
  isOutputSectionVisible: boolean
  showInputParamsDivider: boolean
  showParamsOutputDivider: boolean
  isStepEditorPanelLayoutEnabled: boolean
  isSplitLayout: boolean
  widths: number[]
  paramsIndex: number
  outputIndex: number
  safeNodeId: string
  sourceNodeId?: string | null
  inputData: Record<string, Record<string, unknown>> | null
  outputData: Record<string, unknown> | null
  parametersContent: ReactNode
  workflowMetadata?: WorkflowMetadata
  handleResize: (dividerIndex: number, deltaX: number) => void
  handleResizeEnd: () => void
  containerRef: React.RefObject<HTMLDivElement | null>
  showPreviousArrow: boolean
  showNextArrow: boolean
}

function slotClassName(isVisible: boolean): string {
  return isVisible ? styles.panelSlot : `${styles.panelSlot} ${styles.panelSlotHidden}`
}

function paramsSlotClassName(isVisible: boolean): string {
  if (!isVisible) {
    return `${styles.panelSlot} ${styles.panelSlotHidden}`
  }
  return styles.paramsSlot
}

export function StepEditorPanelColumns({
  mountInputSection,
  mountParamsSection,
  mountOutputSection,
  isInputSectionVisible,
  isParamsSectionVisible,
  isOutputSectionVisible,
  showInputParamsDivider,
  showParamsOutputDivider,
  isStepEditorPanelLayoutEnabled,
  isSplitLayout,
  widths,
  paramsIndex,
  outputIndex,
  safeNodeId,
  sourceNodeId,
  inputData,
  outputData,
  parametersContent,
  workflowMetadata,
  handleResize,
  handleResizeEnd,
  containerRef,
  showPreviousArrow,
  showNextArrow,
  showInputPanel,
}: Readonly<StepEditorPanelColumnsProps>) {
  const inputPanelId = `step-editor-${safeNodeId}-input`
  const paramsPanelId = `step-editor-${safeNodeId}-parameters`
  const outputPanelId = `step-editor-${safeNodeId}-output`

  const inputParamsDividerBounds = getResizablePanelPairBounds(widths[0], widths[1])
  const paramsOutputDividerIndex = showInputPanel ? 1 : 0
  const paramsOutputDividerBounds = getResizablePanelPairBounds(
    widths[paramsOutputDividerIndex],
    widths[paramsOutputDividerIndex + 1]
  )

  return (
    <div
      ref={containerRef}
      className={styles.panelRow}
      data-padding-left={showPreviousArrow ? undefined : 'sm'}
      data-padding-right={showNextArrow ? undefined : 'sm'}
    >
      {mountInputSection && (
        <>
          <div
            id={inputPanelId}
            className={slotClassName(isInputSectionVisible)}
            style={getStepEditorPanelSlotStyle(isStepEditorPanelLayoutEnabled, isSplitLayout, widths[0])}
          >
            <InputPanel
              key={safeNodeId}
              nodeId={safeNodeId}
              executionData={inputData}
              sourceNodeId={sourceNodeId}
              workflowMetadata={workflowMetadata}
            />
          </div>
          {showInputParamsDivider && (
            <ResizableColumnDivider
              onResize={handleResize.bind(null, 0)}
              onResizeEnd={handleResizeEnd}
              currentValue={Math.round(widths[0])}
              minValue={inputParamsDividerBounds.min}
              maxValue={inputParamsDividerBounds.max}
              ariaControls={inputPanelId}
              aria-label="Resize input and parameters panels"
            />
          )}
        </>
      )}
      {mountParamsSection && (
        <div
          id={paramsPanelId}
          className={paramsSlotClassName(isParamsSectionVisible)}
          style={getStepEditorPanelSlotStyle(isStepEditorPanelLayoutEnabled, isSplitLayout, widths[paramsIndex])}
        >
          <Panel variant="raised" className={styles.panel}>
            <PanelMain className={styles.panelMain}>
              <PanelMainBody className={styles.panelBody}>{parametersContent}</PanelMainBody>
            </PanelMain>
          </Panel>
        </div>
      )}
      {showParamsOutputDivider && (
        <ResizableColumnDivider
          onResize={handleResize.bind(null, paramsOutputDividerIndex)}
          onResizeEnd={handleResizeEnd}
          currentValue={Math.round(widths[paramsIndex])}
          minValue={paramsOutputDividerBounds.min}
          maxValue={paramsOutputDividerBounds.max}
          ariaControls={paramsPanelId}
          aria-label="Resize parameters and output panels"
        />
      )}
      {mountOutputSection && (
        <div
          id={outputPanelId}
          className={slotClassName(isOutputSectionVisible)}
          style={getStepEditorPanelSlotStyle(isStepEditorPanelLayoutEnabled, isSplitLayout, widths[outputIndex])}
        >
          <OutputPanel outputData={outputData} nodeId={safeNodeId} />
        </div>
      )}
    </div>
  )
}
