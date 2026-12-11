import { Divider, Flex, FlexItem, TextInput, Tooltip } from '@patternfly/react-core'
import type { Dispatch, ReactNode } from 'react'

import { WorkflowPublishStatusBadge } from '../../components/WorkflowPublishStatusBadge'
import { projectSelectorUx } from '../../hooks/projectSelectorUtils'

import type { BuilderAction } from './builderReducer'
import styles from './BuilderWorkflowPageHeader.module.css'
import type { BuilderPermissions } from './useBuilderPermissions'
import { WorkflowDescriptionControl } from './WorkflowDescriptionControl'

export type BuilderEditorTitleSlotProps = Readonly<{
  workflowName: string
  workflowDescription: string
  isNew: boolean
  publishedVersionId: string | null
  currentVersionId?: string | null
  isBuiltin: boolean
  builderPermissions: BuilderPermissions
  ProjectSelector: ReactNode
  projectDisplayName?: string | null
  dispatch: Dispatch<BuilderAction>
  markDirty: () => void
  keepControlsOnOneRow?: boolean
  builderDocLink?: string
}>

function BuilderTitleSlotProjectControl({
  keepControlsOnOneRow,
  ProjectSelector,
}: Readonly<{
  keepControlsOnOneRow: boolean
  ProjectSelector: ReactNode
}>) {
  // QoL: "Project:" outside the typeahead; in-toggle prefix omitted via hideTogglePrefixLabel.
  if (keepControlsOnOneRow) {
    return (
      <FlexItem className={styles.titleSlotProjectItem} flex={{ default: undefined }}>
        <Flex
          alignItems={{ default: 'alignItemsCenter' }}
          gap={{ default: 'gapXs' }}
          flexWrap={{ default: 'nowrap' }}
          className={styles.projectSelectorWithExternalLabel}
        >
          <FlexItem flex={{ default: 'flexNone' }}>
            <span className={styles.projectExternalLabel}>{projectSelectorUx.togglePrefixLabel}</span>
          </FlexItem>
          <FlexItem className={styles.projectSelectorHideInternalPrefix} flex={{ default: 'flexNone' }}>
            {ProjectSelector}
          </FlexItem>
        </Flex>
      </FlexItem>
    )
  }

  return <FlexItem flex={{ default: 'flexNone' }}>{ProjectSelector}</FlexItem>
}

export function BuilderEditorTitleSlot({
  workflowName,
  workflowDescription,
  isNew,
  publishedVersionId,
  currentVersionId,
  isBuiltin,
  builderPermissions,
  ProjectSelector,
  dispatch,
  markDirty,
  keepControlsOnOneRow = false,
  builderDocLink,
}: BuilderEditorTitleSlotProps) {
  const chromeControlSize = keepControlsOnOneRow ? 'sm' : undefined
  const showProjectControls = builderPermissions.canEdit || isBuiltin
  const titleSlotClassName = [
    styles.titleSlot,
    keepControlsOnOneRow ? styles.titleSlotSingleRow : null,
    keepControlsOnOneRow ? styles.titleSlotQolToolbar : null,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <Flex
      className={titleSlotClassName}
      data-testid="builder-title-slot"
      gap={{ default: keepControlsOnOneRow ? 'gapSm' : 'gapMd' }}
      alignItems={{ default: 'alignItemsCenter' }}
      flexWrap={{ default: keepControlsOnOneRow ? 'nowrap' : 'wrap' }}
    >
      <FlexItem className={styles.workflowName} data-testid="builder-workflow-name">
        <Tooltip
          content={builderPermissions.tooltips.edit}
          trigger={builderPermissions.canEdit ? 'manual' : 'mouseenter focus'}
        >
          <TextInput
            id="workflow-name-input"
            type="text"
            aria-label="Workflow name"
            className={keepControlsOnOneRow ? styles.workflowNameInsetInput : undefined}
            value={workflowName}
            isDisabled={!builderPermissions.canEdit}
            onChange={(_event, value) => {
              dispatch({ type: 'SET_WORKFLOW_NAME', payload: value })
              markDirty()
            }}
            placeholder="Workflow name"
          />
        </Tooltip>
      </FlexItem>
      <FlexItem flex={{ default: 'flexNone' }}>
        <WorkflowDescriptionControl
          description={workflowDescription}
          canEdit={builderPermissions.canEdit}
          controlSize={chromeControlSize}
          builderDocLink={builderDocLink}
          onSaveDescription={(nextDescription) => {
            if (nextDescription === workflowDescription) return
            dispatch({ type: 'SET_WORKFLOW_DESCRIPTION', payload: nextDescription })
            markDirty()
          }}
        />
      </FlexItem>
      {!isNew && (
        <FlexItem flex={{ default: 'flexNone' }}>
          <WorkflowPublishStatusBadge publishedVersionId={publishedVersionId} currentVersionId={currentVersionId} />
        </FlexItem>
      )}
      {keepControlsOnOneRow && !isNew && showProjectControls && (
        <FlexItem className={styles.titleSlotInsetDivider} aria-hidden>
          <Divider orientation={{ default: 'vertical' }} />
        </FlexItem>
      )}
      {showProjectControls ? (
        <BuilderTitleSlotProjectControl keepControlsOnOneRow={keepControlsOnOneRow} ProjectSelector={ProjectSelector} />
      ) : null}
    </Flex>
  )
}
