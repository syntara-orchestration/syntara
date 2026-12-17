import { Alert, Button, Flex, FlexItem, Stack, StackItem, Title } from '@patternfly/react-core'
import { RhUiExternalLinkIcon } from '@patternfly/react-icons'
import type { Node } from '@xyflow/react'
import { useEffect, useId, useRef, type ReactNode } from 'react'

import { SynPanel } from '../../components/layout/SynPanel'
import { useFeatureFlag } from '../../providers/use-feature-flag'
import type { NodeType } from '../workflows/canvas/nodes/NodeType'

import { useStepExecutionData } from './panels/hooks/useStepExecutionData'
import { StepEditorQolHeader } from './StepEditorQolHeader'
import { StepEditorPanelBody } from './panels/StepEditorPanelBody'
import { StepEditorHeaderLayoutProvider } from './step-forms/shared/stepEditorHeaderLayoutContext'
import { StepFormTabBarProvider } from './step-forms/shared/StepFormTabBarContext'
import type { WorkflowMetadata } from './types/workflowMetadata'

function DocumentationButton({ href }: Readonly<{ href: string }>) {
  return (
    <Button
      variant="link"
      icon={<RhUiExternalLinkIcon />}
      iconPosition="end"
      component="a"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Documentation (opens in a new tab)"
    >
      Documentation
    </Button>
  )
}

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

type StepEditorToolbarProps = Readonly<{
  closeAriaLabel: string
  docLink?: string
  formId?: string
  headerActions?: ReactNode
  isStepEditorQolEnabled: boolean
  mode: 'add' | 'edit'
  onClose?: () => void
  readOnly?: boolean
  showClose: boolean
}>

function StepEditorToolbar({
  closeAriaLabel,
  docLink,
  formId,
  headerActions,
  isStepEditorQolEnabled,
  mode,
  onClose,
  readOnly,
  showClose,
}: StepEditorToolbarProps) {
  const showHeaderActions = Boolean(headerActions) && (!readOnly || isStepEditorQolEnabled)
  const handleUpdateClick = () => {
    if (formId) {
      const element = document.getElementById(formId)
      if (element instanceof HTMLFormElement) {
        element.requestSubmit()
        return
      }
    }
    onClose?.()
  }

  return (
    <Flex
      justifyContent={{ default: 'justifyContentFlexEnd' }}
      alignItems={{ default: 'alignItemsCenter' }}
      gap={{ default: 'gapSm' }}
    >
      {docLink ? (
        <FlexItem>
          <DocumentationButton href={docLink} />
        </FlexItem>
      ) : null}
      {showHeaderActions ? <FlexItem data-testid="step-editor-header-actions">{headerActions}</FlexItem> : null}
      {showClose && (
        <>
          <FlexItem>
            <Button
              variant={readOnly ? 'secondary' : 'link'}
              size={readOnly ? 'sm' : undefined}
              onClick={() => {
                onClose?.()
              }}
              aria-label={closeAriaLabel}
              type="button"
            >
              {readOnly ? 'Close' : 'Cancel'}
            </Button>
          </FlexItem>
          {!readOnly && (
            <FlexItem>
              <Button variant="secondary" size="sm" onClick={handleUpdateClick} type="button">
                {mode === 'add' ? 'Create' : 'Update'}
              </Button>
            </FlexItem>
          )}
        </>
      )}
    </Flex>
  )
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
  const hasVisibleHeading = useQolHeader
    ? Boolean(panelHeadingText || headerContent)
    : Boolean(panelHeadingText && headerContent)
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
            <Flex
              justifyContent={{ default: 'justifyContentSpaceBetween' }}
              alignItems={{ default: 'alignItemsCenter' }}
            >
              <FlexItem grow={{ default: 'grow' }} style={{ minWidth: 0 }}>
                <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapMd' }}>
                  {headerIcon && (
                    <FlexItem
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        flexShrink: 0,
                        paddingLeft: 'var(--pf-t--global--spacer--xs)',
                        paddingRight: 'var(--pf-t--global--spacer--xs)',
                      }}
                    >
                      {headerIcon}
                    </FlexItem>
                  )}
                  {useQolHeader ? (
                    <StepEditorQolHeader
                      workflowName={resolvedWorkflowName}
                      stepTitleSlot={headerContent ?? undefined}
                      stepTitleText={resolvedStepTitleText}
                      readOnly={readOnly}
                      headingId={hasVisibleHeading ? headingId : undefined}
                    />
                  ) : (
                    <>
                      {panelHeadingText && !headerContent ? (
                        <FlexItem>
                          <Title headingLevel="h2" id={headingId} className="pf-v6-u-screen-reader">
                            {panelLabel}
                          </Title>
                        </FlexItem>
                      ) : null}
                      {headerContent ? (
                        <FlexItem id={hasVisibleHeading ? headingId : undefined}>{headerContent}</FlexItem>
                      ) : null}
                    </>
                  )}
                </Flex>
              </FlexItem>
              <FlexItem flex={{ default: 'flexShrink0' }}>
                <StepEditorToolbar
                  closeAriaLabel={closeAriaLabel}
                  docLink={docLink}
                  formId={formId}
                  headerActions={headerActions}
                  isStepEditorQolEnabled={isStepEditorQolEnabled}
                  mode={mode}
                  onClose={onClose}
                  readOnly={readOnly}
                  showClose={showClose}
                />
              </FlexItem>
            </Flex>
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
