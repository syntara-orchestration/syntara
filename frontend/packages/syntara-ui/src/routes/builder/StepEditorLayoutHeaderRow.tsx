import { Flex, FlexItem, Title } from '@patternfly/react-core'
import type { ReactNode } from 'react'

import { StepEditorQolHeader } from './StepEditorQolHeader'
import { StepEditorToolbar, type StepEditorToolbarProps } from './StepEditorToolbar'

type StepEditorLayoutHeaderRowProps = Readonly<{
  headerIcon?: ReactNode
  useQolHeader: boolean
  resolvedWorkflowName: string
  headerContent?: ReactNode
  resolvedStepTitleText: string
  readOnly?: boolean
  headingId: string
  hasVisibleHeading: boolean
  panelHeadingText?: string
  hasHeaderContent: boolean
  panelLabel: string
  toolbarProps: StepEditorToolbarProps
}>

export function StepEditorLayoutHeaderRow({
  headerIcon,
  useQolHeader,
  resolvedWorkflowName,
  headerContent,
  resolvedStepTitleText,
  readOnly,
  headingId,
  hasVisibleHeading,
  panelHeadingText,
  hasHeaderContent,
  panelLabel,
  toolbarProps,
}: StepEditorLayoutHeaderRowProps) {
  return (
    <Flex
      data-testid="step-editor-layout-header"
      justifyContent={{ default: 'justifyContentSpaceBetween' }}
      alignItems={{ default: 'alignItemsCenter' }}
      style={{ gap: 'var(--pf-t--global--spacer--sm)', minWidth: 0, width: '100%' }}
    >
      <FlexItem style={{ minWidth: 0, overflow: 'hidden', flex: '1 1 0' }}>
        <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapMd' }}>
          {headerIcon ? (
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
          ) : null}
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
              {panelHeadingText && !hasHeaderContent ? (
                <FlexItem>
                  <Title headingLevel="h2" id={headingId} className="pf-v6-u-screen-reader">
                    {panelLabel}
                  </Title>
                </FlexItem>
              ) : null}
              {hasHeaderContent ? (
                <FlexItem id={hasVisibleHeading ? headingId : undefined}>{headerContent}</FlexItem>
              ) : null}
            </>
          )}
        </Flex>
      </FlexItem>
      <FlexItem style={{ flexShrink: 0 }}>
        <StepEditorToolbar {...toolbarProps} />
      </FlexItem>
    </Flex>
  )
}
