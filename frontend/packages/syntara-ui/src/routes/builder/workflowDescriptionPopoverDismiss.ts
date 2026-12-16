import { useEffect, type RefObject } from 'react'

const OUTSIDE_FOCUSABLE_SELECTOR =
  'input:not([disabled]), textarea:not([disabled]), button:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'

/**
 * PatternFly inputs often receive clicks on `.pf-v6-c-form-control` wrappers;
 * `closest('input')` does not walk into descendants, so map those to the real control.
 */
export function resolveDescriptionOutsideFocusTarget(target: Element): HTMLElement | null {
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLButtonElement ||
    target instanceof HTMLSelectElement
  ) {
    return target
  }

  const focusableAncestor = target.closest<HTMLElement>(OUTSIDE_FOCUSABLE_SELECTOR)
  if (focusableAncestor) return focusableAncestor

  const workflowNameRoot = target.closest('[data-testid="builder-workflow-name"]')
  const workflowNameInput = workflowNameRoot?.querySelector('input')
  if (workflowNameInput instanceof HTMLInputElement) return workflowNameInput

  const formControl = target.closest('.pf-v6-c-form-control')
  const nestedInput = formControl?.querySelector<HTMLElement>('input, textarea')
  if (nestedInput instanceof HTMLElement) return nestedInput

  return null
}

export function scheduleFocusDescriptionOutsideTarget(element: HTMLElement): void {
  const focus = () => {
    if (!element.isConnected) return
    element.focus({ preventScroll: true })
  }

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      focus()
      let attempts = 0
      const intervalId = window.setInterval(() => {
        focus()
        attempts += 1
        if (attempts > 12 || document.activeElement === element) {
          window.clearInterval(intervalId)
        }
      }, 25)
    })
  })
}

type DescriptionOutsideDismissRefs = Readonly<{
  closedByPointerRef: RefObject<boolean>
  outsideFocusTargetRef: RefObject<HTMLElement | null>
}>

export function useWorkflowDescriptionOutsideDismissTracking(
  triggerRef: RefObject<HTMLButtonElement | null>,
  refs: DescriptionOutsideDismissRefs
): void {
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const inTrigger = triggerRef.current?.contains(target) ?? false
      const inPopover = Boolean(
        target.closest('[role="dialog"], .pf-v6-c-popover, .pf-v6-c-popover__content, .pf-v6-c-popover__header')
      )
      const outside = !inTrigger && !inPopover
      refs.closedByPointerRef.current = outside
      refs.outsideFocusTargetRef.current = outside ? resolveDescriptionOutsideFocusTarget(target) : null
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [refs.closedByPointerRef, refs.outsideFocusTargetRef, triggerRef])
}
