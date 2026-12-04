import { Panel, PanelMain, PanelMainBody } from '@patternfly/react-core'
import type { ReactNode } from 'react'

import { ResizableColumnDivider } from '../../../components/ResizableColumnDivider'
import type { WorkflowMetadata } from '../types/workflowMetadata'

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
            className={slotClassName(isInputSectionVisible)}
            style={getStepEditorPanelSlotStyle(isStepEditorPanelLayoutEnabled, isSplitLayout, widths[0])}
          >
            <InputPanel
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
              aria-label="Resize input and parameters panels"
            />
          )}
        </>
      )}
      {mountParamsSection && (
        <div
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
          onResize={handleResize.bind(null, showInputPanel ? 1 : 0)}
          onResizeEnd={handleResizeEnd}
          currentValue={Math.round(widths[paramsIndex])}
          aria-label="Resize parameters and output panels"
        />
      )}
      {mountOutputSection && (
        <div
          className={slotClassName(isOutputSectionVisible)}
          style={getStepEditorPanelSlotStyle(isStepEditorPanelLayoutEnabled, isSplitLayout, widths[outputIndex])}
        >
          <OutputPanel outputData={outputData} nodeId={safeNodeId} />
        </div>
      )}
    </div>
  )
}
