import { Content, ContentVariants, Divider, Flex, FlexItem, Title, TitleSizes, Tooltip } from '@patternfly/react-core'
import type { ReactNode } from 'react'

import styles from './StepEditorQolHeader.module.css'

type StepEditorQolHeaderProps = Readonly<{
  workflowName: string
  stepTitleSlot?: ReactNode
  stepTitleText: string
  readOnly?: boolean
  headingId?: string
}>

function TruncatedWorkflowName({ name }: Readonly<{ name: string }>) {
  const label = (
    <Content component={ContentVariants.small} className={styles.workflowLabel}>
      Workflow:{' '}
      <span data-testid="step-editor-workflow-name" className={styles.workflowName}>
        {name}
      </span>
    </Content>
  )

  if (name.length <= 32) {
    return label
  }

  return (
    <Tooltip content={name} trigger={['mouseenter', 'focus']} entryDelay={300}>
      <span>{label}</span>
    </Tooltip>
  )
}

export function StepEditorQolHeader({
  workflowName,
  stepTitleSlot,
  stepTitleText,
  readOnly,
  headingId,
}: StepEditorQolHeaderProps) {
  return (
    <FlexItem className={styles.root} data-testid="step-editor-qol-header">
      <Flex
        className={styles.inner}
        alignItems={{ default: 'alignItemsCenter' }}
        role="group"
        aria-label="Step editor header"
      >
        <FlexItem className={styles.workflowSegment}>
          <TruncatedWorkflowName name={workflowName} />
        </FlexItem>
        <Divider className={styles.divider} orientation={{ default: 'vertical' }} />
        <FlexItem className={styles.titleSegment} id={headingId}>
          {readOnly || !stepTitleSlot ? (
            <Title headingLevel="h2" size={TitleSizes.md} className={styles.readOnlyTitle}>
              {stepTitleText}
            </Title>
          ) : (
            stepTitleSlot
          )}
        </FlexItem>
      </Flex>
    </FlexItem>
  )
}
