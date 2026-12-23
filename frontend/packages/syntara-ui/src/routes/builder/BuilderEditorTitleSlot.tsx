import { Content, ContentVariants, Divider, Flex, FlexItem, TextInput, Tooltip } from '@patternfly/react-core'
import { useId, useLayoutEffect, useRef, useState, type Dispatch, type ReactNode } from 'react'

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

/** True when text is clipped (inputs: glyph width vs padded client box — scrollWidth false-positives). */
function isTextTruncated(el: HTMLElement, text: string): boolean {
  if (!text) return false
  if (el instanceof HTMLInputElement) {
    const style = getComputedStyle(el)
    const padStart = Number.parseFloat(style.paddingInlineStart) || 0
    const padEnd = Number.parseFloat(style.paddingInlineEnd) || 0
    const available = el.clientWidth - padStart - padEnd
    if (available <= 0) return false
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx) return el.scrollWidth > el.clientWidth + 1
    ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].filter(Boolean).join(' ')
    return ctx.measureText(text).width > available + 1
  }
  return el.scrollWidth > el.clientWidth + 1
}

function useTruncationTooltip(fullText: string): {
  content: string
  isVisible: boolean
  showIfTruncated: (el: HTMLElement | null) => void
  hide: () => void
} {
  const [isVisible, setIsVisible] = useState(false)

  return {
    content: fullText,
    isVisible,
    showIfTruncated: (el: HTMLElement | null) => {
      setIsVisible(Boolean(el && fullText && isTextTruncated(el, fullText)))
    },
    hide: () => setIsVisible(false),
  }
}

function BuilderTitleSlotSavedProject({ projectName }: Readonly<{ projectName: string }>) {
  const projectLabelId = useId()
  const projectValueId = useId()
  const valueRef = useRef<HTMLSpanElement>(null)
  const truncation = useTruncationTooltip(projectName)

  return (
    <FlexItem className={styles.titleSlotProjectItem} data-testid="builder-title-project">
      {/*
        Single Content node (no nested small/p): nested PF Content shifts the toolbar
        baseline and can look like a second inner pill around the value.
      */}
      <Tooltip content={truncation.content} position="bottom" trigger="manual" isVisible={truncation.isVisible}>
        <Content component={ContentVariants.p} className={styles.projectSavedPlainText}>
          <span id={projectLabelId} className={styles.projectExternalLabel}>
            {projectSelectorUx.togglePrefixLabel}
          </span>{' '}
          {/* Read-only label: focusable for truncation tooltip, not an action control. */}
          <span
            id={projectValueId}
            className={styles.projectSavedPlainValueButton}
            role="textbox"
            aria-readonly="true"
            tabIndex={0}
            aria-labelledby={`${projectLabelId} ${projectValueId}`}
            onMouseEnter={() => truncation.showIfTruncated(valueRef.current)}
            onMouseLeave={truncation.hide}
            onFocus={() => truncation.showIfTruncated(valueRef.current)}
            onBlur={truncation.hide}
          >
            <span ref={valueRef} className={styles.projectSavedPlainValue} data-testid="builder-title-project-value">
              {projectName}
            </span>
          </span>
        </Content>
      </Tooltip>
    </FlexItem>
  )
}

function BuilderTitleSlotProjectTypeahead({
  ProjectSelector,
  projectDisplayName,
}: Readonly<{
  ProjectSelector: ReactNode
  projectDisplayName?: string | null
}>) {
  const containerRef = useRef<HTMLDivElement>(null)
  const projectName = projectDisplayName?.trim() || ''
  const truncation = useTruncationTooltip(projectName)

  const showIfInputTruncated = () => {
    const input = containerRef.current?.querySelector('input')
    truncation.showIfTruncated(input ?? null)
  }

  return (
    <FlexItem
      className={styles.titleSlotProjectItem}
      data-testid="builder-title-project"
      data-qol-project-typeahead=""
      onMouseEnter={showIfInputTruncated}
      onMouseLeave={truncation.hide}
      onFocus={showIfInputTruncated}
      onBlur={truncation.hide}
    >
      <Tooltip content={truncation.content} position="bottom" trigger="manual" isVisible={truncation.isVisible}>
        <div ref={containerRef}>
          <Flex
            alignItems={{ default: 'alignItemsCenter' }}
            gap={{ default: 'gapNone' }}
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
        </div>
      </Tooltip>
    </FlexItem>
  )
}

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
    return <BuilderTitleSlotSavedProject projectName={projectDisplayName?.trim() || '—'} />
  }

  // QoL: "Project:" outside the typeahead; in-toggle prefix omitted via hideTogglePrefixLabel.
  if (keepControlsOnOneRow) {
    return (
      <BuilderTitleSlotProjectTypeahead ProjectSelector={ProjectSelector} projectDisplayName={projectDisplayName} />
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
  const [isNameTipVisible, setIsNameTipVisible] = useState(false)

  const resetNameScrollToStart = () => {
    const input = nameInputRef.current
    if (!input || document.activeElement === input) return
    input.scrollLeft = 0
  }

  /** Keep the caret (and typed characters) inside the visible input while editing. */
  const ensureCaretInView = () => {
    const input = nameInputRef.current
    if (!input || document.activeElement !== input) return
    const caret = input.selectionEnd ?? input.value.length
    if (caret >= input.value.length) {
      input.scrollLeft = input.scrollWidth
      return
    }
    // Mid-string: approximate caret x via value prefix width, then scroll into the viewport.
    const style = getComputedStyle(input)
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].filter(Boolean).join(' ')
    const caretX = ctx.measureText(input.value.slice(0, caret)).width
    const padStart = Number.parseFloat(style.paddingInlineStart) || 0
    const viewStart = input.scrollLeft
    const viewEnd = viewStart + input.clientWidth
    const caretPos = caretX + padStart
    if (caretPos < viewStart) input.scrollLeft = Math.max(0, caretPos)
    else if (caretPos > viewEnd - 2) input.scrollLeft = caretPos - input.clientWidth + 2
  }

  const showNameTipIfNeeded = () => {
    if (!canEdit) {
      setIsNameTipVisible(Boolean(editTooltip))
      return
    }
    if (!keepControlsOnOneRow) {
      setIsNameTipVisible(false)
      return
    }
    const input = nameInputRef.current
    setIsNameTipVisible(Boolean(input && isTextTruncated(input, workflowName)))
  }

  const hideNameTip = () => setIsNameTipVisible(false)

  // Idle: pin scroll to start for end-ellipsis. Focused: keep caret visible after each keystroke
  // (and again after toolbar remasure, which can run in the same frame).
  useLayoutEffect(() => {
    if (!keepControlsOnOneRow) return
    const input = nameInputRef.current
    if (input && document.activeElement === input) {
      ensureCaretInView()
      const raf1 = requestAnimationFrame(() => {
        ensureCaretInView()
        requestAnimationFrame(ensureCaretInView)
      })
      return () => cancelAnimationFrame(raf1)
    }
    resetNameScrollToStart()
  }, [workflowName, keepControlsOnOneRow])

  const nameTooltipContent = !canEdit ? editTooltip : workflowName

  return (
    <Tooltip content={nameTooltipContent} position="bottom" trigger="manual" isVisible={isNameTipVisible}>
      <TextInput
        id="workflow-name-input"
        ref={nameInputRef}
        type="text"
        aria-label="Workflow name"
        className={keepControlsOnOneRow ? styles.workflowNameInsetInput : undefined}
        value={workflowName}
        isDisabled={!canEdit}
        onChange={(_event, value) => {
          if (keepControlsOnOneRow) {
            setIsNameTipVisible(false)
          }
          onNameChange(value)
        }}
        onSelect={ensureCaretInView}
        onKeyUp={ensureCaretInView}
        onMouseEnter={showNameTipIfNeeded}
        onMouseLeave={hideNameTip}
        onFocus={() => {
          const input = nameInputRef.current
          if (keepControlsOnOneRow && input) {
            // Avoid a full-field selection highlight (reads as a blue block on truncated names).
            requestAnimationFrame(() => {
              if (document.activeElement !== input) return
              const caret = input.selectionEnd ?? input.value.length
              try {
                input.setSelectionRange(caret, caret)
              } catch {
                // Some input types reject setSelectionRange; ignore.
              }
              ensureCaretInView()
            })
          } else {
            requestAnimationFrame(ensureCaretInView)
          }
          if (!keepControlsOnOneRow) return
          if (!canEdit) {
            setIsNameTipVisible(Boolean(editTooltip))
            return
          }
          setIsNameTipVisible(Boolean(input && isTextTruncated(input, workflowName)))
        }}
        onBlur={() => {
          resetNameScrollToStart()
          hideNameTip()
        }}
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

  const qolNewWorkflowTypeahead = keepControlsOnOneRow && isNew

  return (
    <Flex
      className={titleSlotClassName}
      data-testid="builder-title-slot"
      {...(qolNewWorkflowTypeahead ? { 'data-qol-new-workflow-typeahead': '' } : {})}
      gap={{ default: keepControlsOnOneRow ? 'gapXs' : 'gapMd' }}
      alignItems={{ default: 'alignItemsCenter' }}
      flexWrap={{ default: keepControlsOnOneRow ? 'nowrap' : 'wrap' }}
    >
      <FlexItem
        className={styles.workflowName}
        data-testid="builder-workflow-name"
        flex={keepControlsOnOneRow ? { default: 'flex_1' } : undefined}
      >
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
        <FlexItem className={styles.titleSlotStatusItem} flex={{ default: 'flexNone' }}>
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
