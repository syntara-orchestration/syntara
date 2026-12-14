import { Content, ContentVariants, Divider, Flex, FlexItem, TextInput, Tooltip } from '@patternfly/react-core'
import { useRef, useState, type Dispatch, type ReactNode } from 'react'

import { WorkflowPublishStatusBadge } from '../../components/WorkflowPublishStatusBadge'
import { projectSelectorUx } from '../../hooks/projectSelectorUtils'

import type { BuilderAction } from './builderReducer'
import styles from './BuilderWorkflowPageHeader.module.css'
import { EditWorkflowDetailsPopover } from './EditWorkflowDetailsPopover'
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
  onPendingDescriptionChange?: (pendingDescription: string | null) => void
  pendingDescriptionResetKey?: number
}>

function BuilderTitleSlotProjectControl({
  keepControlsOnOneRow,
  isNew,
  ProjectSelector,
  projectDisplayName,
}: Readonly<{
  keepControlsOnOneRow: boolean
  isNew: boolean
  ProjectSelector: ReactNode
  projectDisplayName?: string | null
}>) {
  // QoL: after the first save the project is fixed — show plain text for screen readers.
  if (keepControlsOnOneRow && !isNew) {
    const projectName = projectDisplayName?.trim() || '—'
    return (
      <FlexItem className={styles.titleSlotProjectItem} flex={{ default: 'flexNone' }}>
        {/*
          Single Content node (no nested small/p): nested PF Content shifts the toolbar
          baseline and can look like a second inner pill around the value.
          Ellipsis + native title (not PF Truncate) so short names do not leave a trailing gap.
        */}
        <Content component={ContentVariants.p} className={styles.projectSavedPlainText}>
          <span className={styles.projectExternalLabel}>{projectSelectorUx.togglePrefixLabel}</span>{' '}
          <span className={styles.projectSavedPlainValue} title={projectName}>
            {projectName}
          </span>
        </Content>
      </FlexItem>
    )
  }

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
            <Content component={ContentVariants.p} className={styles.projectExternalLabel}>
              {projectSelectorUx.togglePrefixLabel}
            </Content>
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

function buildTitleSlotDescriptionControl({
  keepControlsOnOneRow,
  workflowName,
  workflowDescription,
  builderPermissions,
  chromeControlSize,
  builderDocLink,
  onPendingDescriptionChange,
  pendingDescriptionResetKey,
  dispatch,
  markDirty,
}: Readonly<{
  keepControlsOnOneRow: boolean
  workflowName: string
  workflowDescription: string
  builderPermissions: BuilderPermissions
  chromeControlSize: 'sm' | undefined
  builderDocLink?: string
  onPendingDescriptionChange?: (pendingDescription: string | null) => void
  pendingDescriptionResetKey?: number
  dispatch: Dispatch<BuilderAction>
  markDirty: () => void
}>): ReactNode {
  if (keepControlsOnOneRow) {
    return (
      <WorkflowDescriptionControl
        description={workflowDescription}
        canEdit={builderPermissions.canEdit}
        controlSize={chromeControlSize}
        builderDocLink={builderDocLink}
        onPendingDescriptionChange={onPendingDescriptionChange}
        pendingDescriptionResetKey={pendingDescriptionResetKey}
        onSaveDescription={(nextDescription) => {
          if (nextDescription === workflowDescription) return
          dispatch({ type: 'SET_WORKFLOW_DESCRIPTION', payload: nextDescription })
          markDirty()
        }}
      />
    )
  }

  if (!builderPermissions.canEdit) {
    return null
  }

  return (
    <EditWorkflowDetailsPopover
      name={workflowName}
      description={workflowDescription}
      onApply={(name, description) => {
        const nameChanged = name !== workflowName
        const descriptionChanged = description !== workflowDescription
        if (nameChanged) dispatch({ type: 'SET_WORKFLOW_NAME', payload: name })
        if (descriptionChanged) dispatch({ type: 'SET_WORKFLOW_DESCRIPTION', payload: description })
        if (nameChanged || descriptionChanged) markDirty()
      }}
    />
  )
}

function BuilderWorkflowNameInput({
  workflowName,
  canEdit,
  editTooltip,
  keepControlsOnOneRow,
  onNameChange,
}: Readonly<{
  workflowName: string
  canEdit: boolean
  editTooltip: string
  keepControlsOnOneRow: boolean
  onNameChange: (value: string) => void
}>) {
  const nameInputRef = useRef<HTMLInputElement>(null)
  const [isNameTruncated, setIsNameTruncated] = useState(false)

  const checkNameTruncation = () => {
    if (!keepControlsOnOneRow || !canEdit) {
      setIsNameTruncated(false)
      return
    }
    const input = nameInputRef.current
    if (!input) return
    setIsNameTruncated(input.scrollWidth > input.clientWidth + 1)
  }

  let nameTooltipContent = ''
  let nameTooltipTrigger: 'mouseenter focus' | 'manual' = 'manual'
  if (!canEdit) {
    nameTooltipContent = editTooltip
    nameTooltipTrigger = 'mouseenter focus'
  } else if (keepControlsOnOneRow && isNameTruncated) {
    nameTooltipContent = workflowName
    nameTooltipTrigger = 'mouseenter focus'
  }

  return (
    <Tooltip content={nameTooltipContent} trigger={nameTooltipTrigger}>
      <TextInput
        id="workflow-name-input"
        ref={nameInputRef}
        type="text"
        aria-label="Workflow name"
        className={keepControlsOnOneRow ? styles.workflowNameInsetInput : undefined}
        value={workflowName}
        isDisabled={!canEdit}
        onChange={(_event, value) => {
          onNameChange(value)
        }}
        onMouseEnter={checkNameTruncation}
        onFocus={checkNameTruncation}
        placeholder="Workflow name"
      />
    </Tooltip>
  )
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
  projectDisplayName,
  dispatch,
  markDirty,
  keepControlsOnOneRow = false,
  builderDocLink,
  onPendingDescriptionChange,
  pendingDescriptionResetKey,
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

  const descriptionControl = buildTitleSlotDescriptionControl({
    keepControlsOnOneRow,
    workflowName,
    workflowDescription,
    builderPermissions,
    chromeControlSize,
    builderDocLink,
    onPendingDescriptionChange,
    pendingDescriptionResetKey,
    dispatch,
    markDirty,
  })

  return (
    <Flex
      className={titleSlotClassName}
      data-testid="builder-title-slot"
      gap={{ default: keepControlsOnOneRow ? 'gapSm' : 'gapMd' }}
      alignItems={{ default: 'alignItemsCenter' }}
      flexWrap={{ default: keepControlsOnOneRow ? 'nowrap' : 'wrap' }}
    >
      <FlexItem className={styles.workflowName} data-testid="builder-workflow-name">
        <BuilderWorkflowNameInput
          workflowName={workflowName}
          canEdit={builderPermissions.canEdit}
          editTooltip={builderPermissions.tooltips.edit}
          keepControlsOnOneRow={keepControlsOnOneRow}
          onNameChange={(value) => {
            dispatch({ type: 'SET_WORKFLOW_NAME', payload: value })
            markDirty()
          }}
        />
      </FlexItem>
      {descriptionControl ? <FlexItem flex={{ default: 'flexNone' }}>{descriptionControl}</FlexItem> : null}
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
        <BuilderTitleSlotProjectControl
          keepControlsOnOneRow={keepControlsOnOneRow}
          isNew={isNew}
          ProjectSelector={ProjectSelector}
          projectDisplayName={projectDisplayName}
        />
      ) : null}
    </Flex>
  )
}
