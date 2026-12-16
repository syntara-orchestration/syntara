/** Readable name stub reserved when deciding whether details+actions fit on one row. */
const DETAILS_NAME_MIN_WIDTH = '8ch'
/**
 * Fixed project *name* budget (same visible length before ellipsis every time).
 * Matches CSS max-width on the value / typeahead input — never a % of the pill.
 */
const DETAILS_PROJECT_NAME_WIDTH = '18ch'
/** Truncated project stub when deciding whether details+actions still fit on one row. */
const DETAILS_PROJECT_MIN_WIDTH = '10ch'

type BoxStyleSnapshot = Readonly<{
  width: string
  minWidth: string
  maxWidth: string
  flex: string
  overflow?: string
}>

function snapshotBoxStyle(el: HTMLElement, includeOverflow = false): BoxStyleSnapshot {
  return {
    width: el.style.width,
    minWidth: el.style.minWidth,
    maxWidth: el.style.maxWidth,
    flex: el.style.flex,
    ...(includeOverflow ? { overflow: el.style.overflow } : {}),
  }
}

function restoreBoxStyle(el: HTMLElement, snapshot: BoxStyleSnapshot): void {
  el.style.width = snapshot.width
  el.style.minWidth = snapshot.minWidth
  el.style.maxWidth = snapshot.maxWidth
  el.style.flex = snapshot.flex
  if (snapshot.overflow !== undefined) el.style.overflow = snapshot.overflow
}

function setMaxContentBox(el: HTMLElement): void {
  el.style.width = 'max-content'
  el.style.minWidth = 'max-content'
  el.style.maxWidth = 'none'
  el.style.flex = '0 0 auto'
}

function setFixedBox(el: HTMLElement, size: string, overflow = 'hidden'): void {
  el.style.flex = `0 0 ${size}`
  el.style.width = size
  el.style.minWidth = size
  el.style.maxWidth = size
  el.style.overflow = overflow
}

export function readFlexGapPx(node: HTMLElement): number {
  const styles = getComputedStyle(node)
  const gap = styles.columnGap !== 'normal' ? styles.columnGap : styles.gap
  const parsed = Number.parseFloat(gap)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Temporary max-content measure (ignores flex shrink / max-width caps). */
export function measureMaxContentWidth(el: HTMLElement): number {
  const previous = snapshotBoxStyle(el)
  setMaxContentBox(el)
  const measured = el.offsetWidth
  restoreBoxStyle(el, previous)
  return measured
}

function readChWidthPx(el: HTMLElement, ch: number): number {
  const fontSize = Number.parseFloat(getComputedStyle(el).fontSize) || 16
  return Math.ceil(ch * fontSize * 0.5)
}

/** Glyph width of the name field (avoids HTML size=N avg-char inflation). */
function measureNameInputContentWidth(input: HTMLInputElement): number {
  const style = getComputedStyle(input)
  const text = input.value || input.placeholder || ' '
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  const textWidth = ctx
    ? (() => {
        ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].filter(Boolean).join(' ')
        return ctx.measureText(text).width
      })()
    : // jsdom / no canvas — approximate with 0.55em per char (narrower than size=N).
      text.length * (Number.parseFloat(style.fontSize) || 16) * 0.55
  const padStart = Number.parseFloat(style.paddingInlineStart) || 0
  const padEnd = Number.parseFloat(style.paddingInlineEnd) || 0
  return Math.ceil(textWidth + padStart + padEnd)
}

/**
 * Minimum details pill width: readable workflow name + truncated project chrome + badge.
 * Stack when this cannot sit beside the actions pill.
 */
export function measureDetailsMinWidth(left: HTMLElement): number {
  const name = left.querySelector<HTMLElement>('[data-testid="builder-workflow-name"]')
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  const previousLeft = snapshotBoxStyle(left)
  const previousName = name ? snapshotBoxStyle(name, true) : null
  const previousProject = project ? snapshotBoxStyle(project, true) : null

  setMaxContentBox(left)
  if (name && previousName) setFixedBox(name, DETAILS_NAME_MIN_WIDTH)
  if (project && previousProject) setFixedBox(project, DETAILS_PROJECT_MIN_WIDTH)

  const measured = left.offsetWidth

  restoreBoxStyle(left, previousLeft)
  if (name && previousName) restoreBoxStyle(name, previousName)
  if (project && previousProject) restoreBoxStyle(project, previousProject)

  return measured
}

function readProjectFieldMaxWidth(project: HTMLElement): {
  field: HTMLInputElement | HTMLElement | null
  maxWidth: string
} {
  const projectInput = project.querySelector('input')
  if (projectInput) return { field: projectInput, maxWidth: projectInput.style.maxWidth }
  const projectValue = project.querySelector<HTMLElement>('[data-testid="builder-title-project-value"]')
  if (projectValue) return { field: projectValue, maxWidth: projectValue.style.maxWidth }
  return { field: null, maxWidth: '' }
}

function hugProjectForPreferredMeasure(project: HTMLElement, field: HTMLElement | null): void {
  project.style.flex = '0 0 auto'
  project.style.width = 'max-content'
  project.style.minWidth = '0'
  project.style.maxWidth = 'none'
  project.style.overflow = 'visible'
  if (field) field.style.maxWidth = DETAILS_PROJECT_NAME_WIDTH
}

function preferredNameWidthPx(name: HTMLElement | null, input: HTMLInputElement | null): number {
  const contentWidth = input ? measureNameInputContentWidth(input) : 0
  const nameMinPx = name ? readChWidthPx(name, 8) : 0
  return Math.max(nameMinPx, contentWidth, 1)
}

/**
 * Preferred details pill width: workflow name content + hugged project (capped name budget).
 * Sets the name box to the glyph width in px (overflow hidden) so the pill grows/shrinks with
 * the name without revealing full text in the focused input (avoids caret flash).
 */
export function measureDetailsPreferredWidth(left: HTMLElement): number {
  const name = left.querySelector<HTMLElement>('[data-testid="builder-workflow-name"]')
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  const input = name?.querySelector('input') ?? null
  const nameWidth = preferredNameWidthPx(name, input)

  const previousLeft = snapshotBoxStyle(left)
  const previousName = name ? snapshotBoxStyle(name, true) : null
  const previousProject = project ? snapshotBoxStyle(project, true) : null
  const projectField = project ? readProjectFieldMaxWidth(project) : { field: null, maxWidth: '' }
  const previousInputOverflow = input?.style.overflow ?? null

  setMaxContentBox(left)
  // Size the name box to glyph width but keep the input clipped — no full-text flash.
  if (name && previousName) setFixedBox(name, `${nameWidth}px`)
  if (input) input.style.overflow = 'hidden'
  if (project && previousProject) hugProjectForPreferredMeasure(project, projectField.field)

  const measured = left.offsetWidth

  restoreBoxStyle(left, previousLeft)
  if (name && previousName) restoreBoxStyle(name, previousName)
  if (input && previousInputOverflow !== null) input.style.overflow = previousInputOverflow
  if (project && previousProject) restoreBoxStyle(project, previousProject)
  if (projectField.field) projectField.field.style.maxWidth = projectField.maxWidth

  return measured
}

export function isActionsClipped(node: HTMLElement, right: HTMLElement): boolean {
  const toolbarRect = node.getBoundingClientRect()
  const rightRect = right.getBoundingClientRect()
  // jsdom reports empty rects — skip the visual fallback there.
  if (toolbarRect.width <= 0 || rightRect.width <= 0) return false
  const host = node.parentElement
  const hostRight = host ? host.getBoundingClientRect().right : toolbarRect.right
  return rightRect.right > toolbarRect.right + 1 || rightRect.right > hostRight - 1
}

/** Preserve caret scroll across temporary measure style mutations on the name field. */
export function withPreservedWorkflowNameCaret(left: HTMLElement, run: () => void): void {
  const input = left.querySelector<HTMLInputElement>('[data-testid="builder-workflow-name"] input')
  const focused = Boolean(input && document.activeElement === input)
  const scrollLeft = input?.scrollLeft ?? 0
  const selectionStart = input?.selectionStart ?? null
  const selectionEnd = input?.selectionEnd ?? null
  run()
  if (!focused || !input) return
  if (selectionStart !== null && selectionEnd !== null) {
    try {
      input.setSelectionRange(selectionStart, selectionEnd)
    } catch {
      // Some input types reject setSelectionRange; ignore.
    }
  }
  const caret = input.selectionEnd ?? input.value.length
  if (caret >= input.value.length) input.scrollLeft = input.scrollWidth
  else input.scrollLeft = scrollLeft
}

export type ApplyDetailsLayoutArgs = Readonly<{
  shouldStack: boolean
  available: number
  rightNeeded: number
  gap: number
  leftMin: number
  leftPreferred: number
}>

export type ApplyDetailsPillLayoutParams = Readonly<{
  node: HTMLElement
  left: HTMLElement
  right: HTMLElement
  stackedClassName: string
  args: ApplyDetailsLayoutArgs
}>

export function applyDetailsPillLayout({
  node,
  left,
  right,
  stackedClassName,
  args,
}: ApplyDetailsPillLayoutParams): void {
  const { shouldStack, available, rightNeeded, gap, leftMin, leftPreferred } = args
  node.classList.toggle(stackedClassName, shouldStack)
  // Actions keep natural width; details hug workflow-name length between min and leftover max.
  right.style.maxWidth = ''
  right.style.width = ''
  if (shouldStack) {
    left.style.maxWidth = '100%'
    left.style.minWidth = ''
    left.style.width = '100%'
    return
  }
  const leftMax = Math.max(0, Math.floor(available - rightNeeded - gap))
  const leftWidth = Math.min(leftMax, Math.max(leftMin, leftPreferred))
  left.style.maxWidth = `${leftMax}px`
  left.style.minWidth = `${leftMin}px`
  left.style.width = `${leftWidth}px`
}
