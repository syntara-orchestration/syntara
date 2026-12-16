import { zodResolver } from '@hookform/resolvers/zod'
import { useEffect, useId, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'

import { detachPromise } from '../../utils/detachPromise'

import { DescriptionEditBody, DescriptionViewBody } from './workflowDescriptionControlParts'
import { EDIT_POPOVER_MIN_WIDTH_PX, syncEditPopoverWidthFromField } from './workflowDescriptionControlPopoverLayout'
import {
  scheduleFocusDescriptionOutsideTarget,
  useWorkflowDescriptionOutsideDismissTracking,
} from './workflowDescriptionPopoverDismiss'
import { workflowDescriptionSchema, type WorkflowDescriptionFormData } from './workflowDescriptionSchema'

type PopoverMode = 'view' | 'edit'

export type UseWorkflowDescriptionPopoverParams = Readonly<{
  description: string
  canEdit: boolean
  builderDocLink?: string
  onSaveDescription: (description: string) => void
  onPendingDescriptionChange?: (pendingDescription: string | null) => void
  pendingDescriptionResetKey?: number
}>

export function useWorkflowDescriptionPopover({
  description,
  canEdit,
  builderDocLink,
  onSaveDescription,
  onPendingDescriptionChange,
  pendingDescriptionResetKey = 0,
}: UseWorkflowDescriptionPopoverParams) {
  const [isPopoverOpen, setIsPopoverOpen] = useState(false)
  const [mode, setMode] = useState<PopoverMode>('view')
  const [editPopoverWidthPx, setEditPopoverWidthPx] = useState(EDIT_POPOVER_MIN_WIDTH_PX)
  const descriptionFieldId = useId()
  const descriptionFieldRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const editLinkRef = useRef<HTMLButtonElement>(null)
  const descriptionInputRef = useRef<HTMLTextAreaElement>(null)
  const isDirtyRef = useRef(false)
  const closedByPointerRef = useRef(false)
  const outsideFocusTargetRef = useRef<HTMLElement | null>(null)
  const focusAfterHiddenRef = useRef<'trigger' | HTMLElement | null>(null)

  const form = useForm<WorkflowDescriptionFormData>({
    resolver: zodResolver(workflowDescriptionSchema, undefined, { mode: 'sync' }),
    defaultValues: { description },
  })
  const { control, handleSubmit, reset, formState } = form

  useWorkflowDescriptionOutsideDismissTracking(triggerRef, {
    closedByPointerRef,
    outsideFocusTargetRef,
  })

  useEffect(() => {
    isDirtyRef.current = formState.isDirty
  }, [formState.isDirty])

  useEffect(() => {
    if (pendingDescriptionResetKey === 0) return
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

  const dismissPopover = ({ focusTrigger = false }: { focusTrigger?: boolean } = {}) => {
    setIsPopoverOpen(false)
    if (!isDirtyRef.current) {
      setMode('view')
    }
    if (focusTrigger) {
      focusAfterHiddenRef.current = 'trigger'
    }
  }

  const handlePopoverHidden = () => {
    const target = focusAfterHiddenRef.current
    focusAfterHiddenRef.current = null
    if (target === 'trigger') {
      focusTriggerSoon()
    } else if (target instanceof HTMLElement) {
      scheduleFocusDescriptionOutsideTarget(target)
    }
  }

  const handleShouldOpen = (_event: MouseEvent | KeyboardEvent, show?: () => void) => {
    closedByPointerRef.current = false
    outsideFocusTargetRef.current = null
    focusAfterHiddenRef.current = null
    setIsPopoverOpen(true)
    if (isDirtyRef.current) {
      setMode('edit')
    }
    show?.()
  }

  const handleShouldClose = (event: MouseEvent | KeyboardEvent, hide?: () => void) => {
    const explicitClose =
      (event.type === 'keydown' && event instanceof KeyboardEvent && event.key === 'Escape') ||
      (event.type === 'click' &&
        event.target instanceof Element &&
        Boolean(event.target.closest('.pf-v6-c-popover__close, [aria-label="Close"]')))
    const outsideTarget =
      !explicitClose && closedByPointerRef.current && outsideFocusTargetRef.current
        ? outsideFocusTargetRef.current
        : null

    if (outsideTarget) {
      focusAfterHiddenRef.current = outsideTarget
    } else if (explicitClose) {
      focusAfterHiddenRef.current = 'trigger'
    }

    dismissPopover()
    hide?.()

    closedByPointerRef.current = false
    outsideFocusTargetRef.current = null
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
        focusAfterHiddenRef.current = 'trigger'
        setIsPopoverOpen(false)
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
      onEscape={() => dismissPopover({ focusTrigger: true })}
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

  return {
    triggerRef,
    isPopoverOpen,
    handleShouldOpen,
    handleShouldClose,
    handlePopoverHidden,
    bodyContent,
    isEditMode,
    editPopoverWidth,
  }
}
