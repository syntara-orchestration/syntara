import { zodResolver } from '@hookform/resolvers/zod'
import {
  Button,
  Content,
  ContentVariants,
  Flex,
  FlexItem,
  HelperText,
  HelperTextItem,
  Popover,
  Stack,
  StackItem,
  TextArea,
  Tooltip,
  type ButtonProps,
} from '@patternfly/react-core'
import { RhUiInformationIcon } from '@patternfly/react-icons'
import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { Controller, useForm, type Control, type FieldError } from 'react-hook-form'

import { DocumentationLinkButton } from '../../components/DocumentationLinkButton'
import { detachPromise } from '../../utils/detachPromise'

import styles from './WorkflowDescriptionControl.module.css'
import {
  WORKFLOW_DESCRIPTION_MAX_LENGTH,
  workflowDescriptionSchema,
  type WorkflowDescriptionFormData,
} from './workflowDescriptionSchema'

/** Keeps Apply + Cancel on one row; default popover/field width. */
const EDIT_POPOVER_MIN_WIDTH_PX = 280

/** Upper bound while the field is widened (popover tracks this size). */
const EDIT_POPOVER_MAX_WIDTH_PX = 20 * 16

/** Approximate horizontal chrome so the resized field stays flush with the body. */
const EDIT_POPOVER_INLINE_PADDING_PX = 32

type PopoverMode = 'view' | 'edit'

export type WorkflowDescriptionControlProps = Readonly<{
  description: string
  canEdit: boolean
  controlSize?: ButtonProps['size']
  builderDocLink?: string
  onSaveDescription: (description: string) => void
  /**
   * Reports an un-Applied popover draft so version-switch / save can treat it as
   * unsaved work. `null` means there is no pending draft.
   */
  onPendingDescriptionChange?: (pendingDescription: string | null) => void
  /** Increment to force-discard any in-progress draft (e.g. view version without saving). */
  pendingDescriptionResetKey?: number
}>

function clampEditPopoverWidth(widthPx: number): number {
  const viewportCap = Math.max(EDIT_POPOVER_MIN_WIDTH_PX, window.innerWidth - 32)
  return Math.min(Math.max(Math.ceil(widthPx), EDIT_POPOVER_MIN_WIDTH_PX), viewportCap, EDIT_POPOVER_MAX_WIDTH_PX)
}

/**
 * Grows the popover to match a user-resized field. Clamps the control's inline
 * width so the field cannot outgrow the tooltip (max-width: 100% also enforces this).
 */
function syncEditPopoverWidthFromField(fieldRoot: HTMLElement): number {
  const control = fieldRoot.querySelector('.pf-v6-c-form-control')
  if (!(control instanceof HTMLElement)) {
    return EDIT_POPOVER_MIN_WIDTH_PX
  }

  if (control.style.width === '') {
    return EDIT_POPOVER_MIN_WIDTH_PX
  }

  const parsedWidth = Number.parseFloat(control.style.width)
  const measuredWidth = control.getBoundingClientRect().width
  let desiredFieldWidth = Number.isFinite(parsedWidth) ? parsedWidth : measuredWidth

  const maxFieldWidth = EDIT_POPOVER_MAX_WIDTH_PX - EDIT_POPOVER_INLINE_PADDING_PX
  if (desiredFieldWidth > maxFieldWidth) {
    desiredFieldWidth = maxFieldWidth
    control.style.width = `${maxFieldWidth}px`
  }

  return clampEditPopoverWidth(desiredFieldWidth + EDIT_POPOVER_INLINE_PADDING_PX)
}

function DescriptionViewBody({
  displayDescription,
  canEdit,
  builderDocLink,
  editLinkRef,
  onEdit,
}: Readonly<{
  displayDescription: string
  canEdit: boolean
  builderDocLink?: string
  editLinkRef: RefObject<HTMLButtonElement | null>
  onEdit: () => void
}>) {
  const showViewActions = canEdit || builderDocLink !== undefined
  return (
    <>
      <Content component={ContentVariants.p}>{displayDescription}</Content>
      {showViewActions ? (
        <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapMd' }} flexWrap={{ default: 'wrap' }}>
          {canEdit ? (
            <FlexItem>
              <Button ref={editLinkRef} variant="link" isInline onClick={onEdit}>
                Edit description
              </Button>
            </FlexItem>
          ) : null}
          {builderDocLink !== undefined ? (
            <FlexItem>
              <DocumentationLinkButton href={builderDocLink} isInline />
            </FlexItem>
          ) : null}
        </Flex>
      ) : null}
    </>
  )
}

function DescriptionEditBody({
  control,
  descriptionFieldId,
  descriptionFieldRef,
  descriptionInputRef,
  descriptionError,
  onEscape,
  onApply,
  onCancel,
  onDraftChange,
}: Readonly<{
  control: Control<WorkflowDescriptionFormData>
  descriptionFieldId: string
  descriptionFieldRef: RefObject<HTMLDivElement | null>
  descriptionInputRef: RefObject<HTMLTextAreaElement | null>
  descriptionError: FieldError | undefined
  onEscape: () => void
  onApply: () => void
  onCancel: () => void
  onDraftChange: (value: string) => void
}>) {
  return (
    <Stack hasGutter className={styles.editBody}>
      <StackItem className={styles.descriptionField}>
        <div ref={descriptionFieldRef}>
          <Controller
            name="description"
            control={control}
            render={({ field }) => (
              <TextArea
                {...field}
                id={descriptionFieldId}
                ref={(element) => {
                  field.ref(element)
                  descriptionInputRef.current = element
                }}
                placeholder="Enter description"
                rows={3}
                resizeOrientation="both"
                maxLength={WORKFLOW_DESCRIPTION_MAX_LENGTH}
                aria-label="Description"
                validated={descriptionError ? 'error' : 'default'}
                onChange={(_event, value) => {
                  field.onChange(value)
                  onDraftChange(value)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    onEscape()
                  }
                }}
              />
            )}
          />
        </div>
        <HelperText>
          <HelperTextItem variant={descriptionError ? 'error' : 'default'}>
            {descriptionError?.message ?? 'Save the workflow to keep this change.'}
          </HelperTextItem>
        </HelperText>
      </StackItem>
      <StackItem className={styles.editActions}>
        <Flex
          className={styles.editActionsRow}
          alignItems={{ default: 'alignItemsCenter' }}
          gap={{ default: 'gapMd' }}
          flexWrap={{ default: 'nowrap' }}
        >
          <FlexItem flex={{ default: 'flexNone' }}>
            <Button variant="primary" onClick={onApply}>
              Apply
            </Button>
          </FlexItem>
          <FlexItem flex={{ default: 'flexNone' }}>
            <Button variant="link" onClick={onCancel}>
              Cancel
            </Button>
          </FlexItem>
        </Flex>
      </StackItem>
    </Stack>
  )
}

export function WorkflowDescriptionControl({
  description,
  canEdit,
  controlSize,
  builderDocLink,
  onSaveDescription,
  onPendingDescriptionChange,
  pendingDescriptionResetKey = 0,
}: WorkflowDescriptionControlProps) {
  const [isPopoverOpen, setIsPopoverOpen] = useState(false)
  const [mode, setMode] = useState<PopoverMode>('view')
  const [editPopoverWidthPx, setEditPopoverWidthPx] = useState(EDIT_POPOVER_MIN_WIDTH_PX)
  const descriptionFieldId = useId()
  const descriptionFieldRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const editLinkRef = useRef<HTMLButtonElement>(null)
  const descriptionInputRef = useRef<HTMLTextAreaElement>(null)
  const isDirtyRef = useRef(false)

  const form = useForm<WorkflowDescriptionFormData>({
    resolver: zodResolver(workflowDescriptionSchema, undefined, { mode: 'sync' }),
    defaultValues: { description },
  })
  const { control, handleSubmit, reset, formState } = form

  useEffect(() => {
    isDirtyRef.current = formState.isDirty
  }, [formState.isDirty])

  useEffect(() => {
    if (pendingDescriptionResetKey === 0) return
    // Defer local UI reset so we don't call setState synchronously inside the effect body.
    const timeoutId = window.setTimeout(() => {
      reset({ description })
      setMode('view')
      setIsPopoverOpen(false)
      onPendingDescriptionChange?.(null)
    }, 0)
    return () => clearTimeout(timeoutId)
  }, [pendingDescriptionResetKey, description, reset, onPendingDescriptionChange])

  const reportDraftChange = (nextDescription: string) => {
    onPendingDescriptionChange?.(nextDescription === description ? null : nextDescription)
  }

  useEffect(() => {
    // Toolbar save updates `description` while the popover may still be dirty.
    // Rebaseline defaults; keepDirtyValues preserves newer mid-request typing.
    reset({ description }, { keepDirtyValues: true })
  }, [description, reset])

  useEffect(() => {
    if (!isPopoverOpen || mode !== 'edit') return

    const fieldRoot = descriptionFieldRef.current
    if (!fieldRoot) return

    const syncPopoverWidth = () => {
      setEditPopoverWidthPx(syncEditPopoverWidthFromField(fieldRoot))
    }

    syncPopoverWidth()
    const observer = new ResizeObserver(syncPopoverWidth)
    const formControl = fieldRoot.querySelector('.pf-v6-c-form-control')
    if (formControl instanceof HTMLElement) {
      observer.observe(formControl)
    } else {
      observer.observe(fieldRoot)
    }
    window.addEventListener('resize', syncPopoverWidth)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', syncPopoverWidth)
    }
  }, [isPopoverOpen, mode])

  useEffect(() => {
    if (mode !== 'edit' || !isPopoverOpen) return
    const id = window.setTimeout(() => {
      descriptionInputRef.current?.focus()
    }, 0)
    return () => clearTimeout(id)
  }, [mode, isPopoverOpen])

  const displayDescription = description.trim().length > 0 ? description : 'No description'

  const focusTriggerSoon = () => {
    window.setTimeout(() => {
      triggerRef.current?.focus()
    }, 0)
  }

  const dismissPopover = () => {
    setIsPopoverOpen(false)
    // Escape / X / outside click: keep the RHF draft and stay in edit so reopen resumes typing.
    // Cancel and Apply are the only paths that clear the draft.
    if (!isDirtyRef.current) {
      setMode('view')
    }
    focusTriggerSoon()
  }

  const handleShouldOpen = (_event: MouseEvent | KeyboardEvent, show?: () => void) => {
    setIsPopoverOpen(true)
    if (isDirtyRef.current) {
      setMode('edit')
    }
    show?.()
  }

  const handleShouldClose = (_event: MouseEvent | KeyboardEvent, hide?: () => void) => {
    dismissPopover()
    hide?.()
  }

  const openEditInPopover = () => {
    if (!formState.isDirty) {
      reset({ description })
    }
    setMode('edit')
  }

  const handleApplyClick = () => {
    detachPromise(
      handleSubmit((data) => {
        onSaveDescription(data.description)
        reset({ description: data.description })
        onPendingDescriptionChange?.(null)
        setMode('view')
        setIsPopoverOpen(false)
        focusTriggerSoon()
      })()
    )
  }

  const handleCancelEdit = () => {
    reset({ description })
    onPendingDescriptionChange?.(null)
    setMode('view')
    window.setTimeout(() => {
      editLinkRef.current?.focus()
    }, 0)
  }

  const isEditMode = mode === 'edit'
  const editPopoverWidth = `${editPopoverWidthPx}px`

  const bodyContent = isEditMode ? (
    <DescriptionEditBody
      control={control}
      descriptionFieldId={descriptionFieldId}
      descriptionFieldRef={descriptionFieldRef}
      descriptionInputRef={descriptionInputRef}
      descriptionError={formState.errors.description}
      onEscape={dismissPopover}
      onApply={handleApplyClick}
      onCancel={handleCancelEdit}
      onDraftChange={reportDraftChange}
    />
  ) : (
    <DescriptionViewBody
      displayDescription={displayDescription}
      canEdit={canEdit}
      builderDocLink={builderDocLink}
      editLinkRef={editLinkRef}
      onEdit={openEditInPopover}
    />
  )

  return (
    <>
      <Popover
        isVisible={isPopoverOpen}
        shouldOpen={handleShouldOpen}
        shouldClose={handleShouldClose}
        headerContent="Workflow description"
        bodyContent={bodyContent}
        triggerAction="click"
        showClose
        aria-label="Workflow description"
        minWidth={isEditMode ? editPopoverWidth : undefined}
        maxWidth={isEditMode ? editPopoverWidth : undefined}
      >
        <Button
          ref={triggerRef}
          variant="plain"
          size={controlSize}
          icon={<RhUiInformationIcon />}
          aria-label="View workflow description"
          aria-expanded={isPopoverOpen}
        />
      </Popover>
      {/* Sibling triggerRef + mouseenter only — wrap breaks click; focus-after-close must not show tip. */}
      <Tooltip
        content="View or edit workflow description"
        position="bottom"
        trigger="mouseenter"
        triggerRef={triggerRef}
        isVisible={isPopoverOpen ? false : undefined}
      />
    </>
  )
}
