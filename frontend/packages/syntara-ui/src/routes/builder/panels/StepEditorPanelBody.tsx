import { Flex, FlexItem } from '@patternfly/react-core'
import type { Node } from '@xyflow/react'
import { useMemo, type ReactNode } from 'react'

import { useFeatureFlag } from '../../../providers/use-feature-flag'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'
import type { WorkflowMetadata } from '../types/workflowMetadata'

import { useAdjacentSteps } from './hooks/useAdjacentSteps'
import { useStepEditorSectionLayout } from './hooks/useStepEditorSectionLayout'
import { RightSidePill } from './RightSidePill'
import styles from './StepEditorPanelBody.module.css'
import { StepEditorPanelColumns } from './StepEditorPanelColumns'
import { StepEditorPanelLayoutProvider } from './StepEditorPanelLayoutContext'
import { getStepEditorPanelVisibility, withResizablePanelDividers } from './stepEditorPanelVisibility'
import { StepPanelNavigationArrow } from './StepPanelNavigationArrow'

type StepEditorPanelBodyProps = {
  showInputPanel: boolean
  showNavigation: boolean
  nodeId?: string
  node?: Node<NodeType['data']>
  sourceNodeId?: string | null
  inputData: Record<string, Record<string, unknown>> | null
  outputData: Record<string, unknown> | null
  parametersContent: ReactNode
  onNavigateToStep?: (nodeId: string) => void
  onAddStep?: (handle?: string) => void
  workflowMetadata?: WorkflowMetadata
  onRegisterResetView?: (resetView: (() => void) | null) => void
}

export function StepEditorPanelBody({
  showInputPanel,
  showNavigation,
  nodeId,
  node,
  sourceNodeId,
  inputData,
  outputData,
  parametersContent,
  onNavigateToStep,
  onAddStep,
  workflowMetadata,
  onRegisterResetView,
}: Readonly<StepEditorPanelBodyProps>) {
  const isStepEditorPanelLayoutEnabled = useFeatureFlag('workflow_builder_qol')
  const { upstream, downstream } = useAdjacentSteps(showNavigation ? nodeId : undefined)
  const showPreviousArrow = showNavigation && upstream.length > 0 && onNavigateToStep != null
  const showNextArrow = showNavigation && downstream.length > 0 && onNavigateToStep != null
  const showAddStepPill = onAddStep != null

  const panelCount: 2 | 3 = showInputPanel ? 3 : 2
  const { sectionLayout, setSectionLayout, widths, handleResize, handleResizeEnd, containerRef } =
    useStepEditorSectionLayout({
      panelCount,
      workflowId: workflowMetadata?.id,
      nodeId,
      isStepEditorPanelLayoutEnabled,
      onRegisterResetView,
    })

  const paramsIndex = showInputPanel ? 1 : 0
  const outputIndex = showInputPanel ? 2 : 1
  const safeNodeId = nodeId ?? ''
  const panelVisibility = withResizablePanelDividers(
    getStepEditorPanelVisibility(showInputPanel, sectionLayout),
    isStepEditorPanelLayoutEnabled
  )

  const layoutContextValue = useMemo(
    () => ({
      isStepEditorPanelLayoutEnabled,
      sectionLayout,
      onSectionLayoutChange: setSectionLayout,
    }),
    [isStepEditorPanelLayoutEnabled, sectionLayout, setSectionLayout]
  )

  return (
    <StepEditorPanelLayoutProvider value={layoutContextValue}>
      <Flex
        alignItems={{ default: 'alignItemsStretch' }}
        flexWrap={{ default: 'nowrap' }}
        gap={{ default: 'gapNone' }}
        className={styles.outerFlex}
      >
        {showPreviousArrow && (
          <FlexItem className={styles.navArrow}>
            <StepPanelNavigationArrow direction="previous" steps={upstream} onNavigate={onNavigateToStep} />
          </FlexItem>
        )}
        <FlexItem flex={{ default: 'flex_1' }} className={styles.contentFlex}>
          <StepEditorPanelColumns
            showInputPanel={showInputPanel}
            mountInputSection={panelVisibility.mountInputSection}
            mountParamsSection={panelVisibility.mountParamsSection}
            mountOutputSection={panelVisibility.mountOutputSection}
            isInputSectionVisible={panelVisibility.isInputSectionVisible}
            isParamsSectionVisible={panelVisibility.isParamsSectionVisible}
            isOutputSectionVisible={panelVisibility.isOutputSectionVisible}
            showInputParamsDivider={panelVisibility.showInputParamsDivider}
            showParamsOutputDivider={panelVisibility.showParamsOutputDivider}
            isStepEditorPanelLayoutEnabled={isStepEditorPanelLayoutEnabled}
            isSplitLayout={panelVisibility.isSplitLayout}
            widths={widths}
            paramsIndex={paramsIndex}
            outputIndex={outputIndex}
            safeNodeId={safeNodeId}
            sourceNodeId={sourceNodeId}
            inputData={inputData}
            outputData={outputData}
            parametersContent={parametersContent}
            workflowMetadata={workflowMetadata}
            handleResize={handleResize}
            handleResizeEnd={handleResizeEnd}
            containerRef={containerRef}
            showPreviousArrow={showPreviousArrow}
            showNextArrow={showNextArrow}
          />
        </FlexItem>
        {(showNextArrow || showAddStepPill) && (
          <FlexItem className={styles.navArrow}>
            <Flex direction={{ default: 'column' }} gap={{ default: 'gapNone' }}>
              {showNextArrow && (
                <FlexItem>
                  <StepPanelNavigationArrow direction="next" steps={downstream} onNavigate={onNavigateToStep} />
                </FlexItem>
              )}
              {showAddStepPill && (
                <FlexItem>
                  <RightSidePill node={node} onAddStep={onAddStep} />
                </FlexItem>
              )}
            </Flex>
          </FlexItem>
        )}
      </Flex>
    </StepEditorPanelLayoutProvider>
  )
}
