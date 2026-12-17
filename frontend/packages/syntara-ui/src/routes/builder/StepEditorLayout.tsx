import { Alert, Stack, StackItem } from '@patternfly/react-core'
import type { Node } from '@xyflow/react'
import { useEffect, useId, useRef, type ReactNode } from 'react'

import { SynPanel } from '../../components/layout/SynPanel'
import { useFeatureFlag } from '../../providers/use-feature-flag'
import type { NodeType } from '../workflows/canvas/nodes/NodeType'

import { useStepExecutionData } from './panels/hooks/useStepExecutionData'
import { StepEditorPanelBody } from './panels/StepEditorPanelBody'
import { StepEditorHeaderLayoutProvider } from './step-forms/shared/StepEditorHeaderLayoutProvider'
import { StepFormTabBarProvider } from './step-forms/shared/StepFormTabBarContext'
import { StepEditorLayoutHeaderRow } from './StepEditorLayoutHeaderRow'
import type { WorkflowMetadata } from './types/workflowMetadata'

function resolveCloseAriaLabel(mode: 'add' | 'edit', readOnly: boolean | undefined): string {
  if (readOnly) {
    return 'Close step editor'
  }
  if (mode === 'add') {
    return 'Cancel step creation'
  }
  return 'Cancel without saving'
}

function resolvePanelLabel(panelHeadingText: string | undefined, mode: 'add' | 'edit'): string {
  if (panelHeadingText && mode === 'edit') {
    return `Step settings: ${panelHeadingText}`
  }
  return 'Workflow step settings'
}

type StepEditorLayoutProps = {
  parametersContent: ReactNode
  headerContent?: ReactNode
  headerIcon?: ReactNode
  headerActions?: ReactNode
  docLink?: string
  showInputPanel: boolean
  nodeId?: string
  node?: Node<NodeType['data']>
  executionId?: string | null
  workflowId?: string | null
  onClose?: () => void
  showClose?: boolean
  sourceNodeId?: string | null
  formId?: string
  showNavigation?: boolean
  onNavigateToStep?: (nodeId: string) => void
  onAddStep?: (handle?: string) => void
  workflowMetadata?: WorkflowMetadata
  tabBarAction?: ReactNode
  readOnly?: boolean
  readOnlyReason?: 'version' | 'permission'
  mode?: 'add' | 'edit'
  panelHeadingText?: string
  workflowDisplayName?: string
  onRegisterResetView?: (resetView: (() => void) | null) => void
}

export function StepEditorLayout({
  parametersContent,
  headerContent,
  headerIcon,
  headerActions,
  docLink,
  showInputPanel,
  nodeId,
  node,
  executionId,
  workflowId,
  onClose,
  showClose = true,
  sourceNodeId,
  formId,
  showNavigation = false,
  onNavigateToStep,
  onAddStep,
  workflowMetadata,
  tabBarAction,
  readOnly,
  readOnlyReason,
  mode = 'edit',
  panelHeadingText,
  workflowDisplayName,
  onRegisterResetView,
}: StepEditorLayoutProps) {
  const isStepEditorQolEnabled = useFeatureFlag('workflow_builder_qol')
  const { inputData, outputData } = useStepExecutionData(nodeId ?? '', executionId, workflowId)
  const headingId = useId()
  const closeAriaLabel = resolveCloseAriaLabel(mode, readOnly)
  const panelLabel = resolvePanelLabel(panelHeadingText, mode)
  const useQolHeader = isStepEditorQolEnabled
  const hasHeaderContent = Boolean(headerContent)
  const hasVisibleHeading = useQolHeader
    ? Boolean(panelHeadingText || hasHeaderContent)
    : Boolean(panelHeadingText && hasHeaderContent)
  const resolvedWorkflowName = workflowDisplayName?.trim() || 'Workflow'
  const resolvedStepTitleText = panelHeadingText?.trim() || 'Untitled step'
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const panel = panelRef.current
    if (!panel) {
      return
    }
    const frame = requestAnimationFrame(() => {
      panel.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [mode, nodeId])

  return (
    <StepEditorHeaderLayoutProvider layout={useQolHeader ? 'qol' : 'legacy'}>
      <SynPanel
        ref={panelRef}
        data-testid="step-editor-panel"
        hasNoPadding
        isFullHeight
        isGlass={false}
        opaqueFloatingFill
        tabIndex={-1}
        style={{
          height: '100%',
          maxHeight: '100%',
          width: '100%',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <Stack style={{ flex: 1, minHeight: 0, height: '100%', overflow: 'hidden' }}>
          <StackItem style={{ padding: 'var(--pf-t--global--spacer--sm)' }}>
            <StepEditorLayoutHeaderRow
              headerIcon={headerIcon}
              useQolHeader={useQolHeader}
              resolvedWorkflowName={resolvedWorkflowName}
              headerContent={headerContent}
              resolvedStepTitleText={resolvedStepTitleText}
              readOnly={readOnly}
              headingId={headingId}
              hasVisibleHeading={hasVisibleHeading}
              panelHeadingText={panelHeadingText}
              hasHeaderContent={hasHeaderContent}
              panelLabel={panelLabel}
              toolbarProps={{
                closeAriaLabel,
                docLink,
                formId,
                headerActions,
                isStepEditorQolEnabled,
                mode,
                onClose,
                readOnly,
                showClose,
              }}
            />
          </StackItem>
          {readOnly && readOnlyReason === 'version' && (
            <StackItem style={{ padding: '0 var(--pf-t--global--spacer--sm)' }}>
              <Alert
                variant="info"
                isInline
                title="You are viewing a previous version. Return to the editor to make changes."
              />
            </StackItem>
          )}
          <StackItem
            isFilled
            style={{
              minHeight: 0,
              overflow: 'visible',
              padding: 'var(--pf-t--global--spacer--sm) 0',
            }}
          >
            <StepEditorPanelBody
              showInputPanel={showInputPanel}
              showNavigation={showNavigation}
              nodeId={nodeId}
              node={node}
              sourceNodeId={sourceNodeId}
              inputData={inputData}
              outputData={outputData}
              parametersContent={
                <StepFormTabBarProvider tabBarAction={tabBarAction}>{parametersContent}</StepFormTabBarProvider>
              }
              onNavigateToStep={onNavigateToStep}
              onAddStep={onAddStep}
              workflowMetadata={workflowMetadata}
              onRegisterResetView={onRegisterResetView}
            />
          </StackItem>
        </Stack>
      </SynPanel>
    </StepEditorHeaderLayoutProvider>
  )
}
