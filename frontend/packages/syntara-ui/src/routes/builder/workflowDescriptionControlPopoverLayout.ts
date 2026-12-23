/** Keeps Apply + Cancel on one row; default popover/field width. */
export const EDIT_POPOVER_MIN_WIDTH_PX = 280

/** Upper bound while the field is widened (popover tracks this size). */
const EDIT_POPOVER_MAX_WIDTH_PX = 20 * 16

/** Approximate horizontal chrome so the resized field stays flush with the body. */
const EDIT_POPOVER_INLINE_PADDING_PX = 32

function clampEditPopoverWidth(widthPx: number): number {
  const viewportCap = Math.max(EDIT_POPOVER_MIN_WIDTH_PX, window.innerWidth - 32)
  return Math.min(Math.max(Math.ceil(widthPx), EDIT_POPOVER_MIN_WIDTH_PX), viewportCap, EDIT_POPOVER_MAX_WIDTH_PX)
}

/**
 * Grows the popover to match a user-resized field. Clamps the control's inline
 * width so the field cannot outgrow the tooltip (max-width: 100% also enforces this).
 */
export function syncEditPopoverWidthFromField(fieldRoot: HTMLElement): number {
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
