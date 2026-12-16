/* eslint-disable max-lines, max-params, complexity -- QoL toolbar DOM layout calculator; measure/apply stay colocated */
/** Readable name stub reserved when deciding whether details+actions fit on one row. */
const DETAILS_NAME_MIN_WIDTH = '8ch'
/**
 * Fixed project *name* budget (same visible length before ellipsis every time).
 * Matches CSS max-width on the value / typeahead input — never a % of the pill.
 */
const DETAILS_PROJECT_NAME_WIDTH = '32ch'
/** Extra width beyond dual-panel fit so workflow + project stay readable (fixed reference pill). */
const STANDARD_DETAILS_PILL_SLACK_PX = 92
/** Workflow name cap on a narrowed canvas so the project name keeps readable space. */
const QOL_COMPACT_WORKFLOW_NAME_CAP_CH = 24
/** Minimum project name field width when side panels / expanded nav narrow the canvas. */
const QOL_COMPACT_PROJECT_MIN_CH = 16
/**
 * QoL new-workflow typeahead: room for the "Select a project" placeholder and chevron.
 * Keep in sync with `projectSelectorUx.selectProjectPlaceholder` length.
 */
const QOL_PROJECT_TYPEAHEAD_MIN_CH = 22
/** Floor for PF caret width when controls are not measurable (jsdom / mid-layout). */
const QOL_PROJECT_TYPEAHEAD_CHEVRON_MIN_CH = 2
/** Trailing inset so the caret is not clipped by pill/body overflow. */
const QOL_NEW_WORKFLOW_PILL_END_CLIP_PAD_PX = 6
/** Closed PF typeahead uses this as `input` value — not an empty string. */
const QOL_PROJECT_TYPEAHEAD_PLACEHOLDER = 'Select a project'
/** Layout stub for project typeahead when measuring min / preferred pill width. */
const DETAILS_PROJECT_TYPEAHEAD_STUB_WIDTH = `${QOL_PROJECT_TYPEAHEAD_MIN_CH}ch`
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

export type ToolbarDetailsBaselineState = Readonly<{
  baselineContentKey: string
  baselineAvailable: number
  frozenDetailsWidth: number
  /** Toolbar host width observed with expanded nav and Add step open. */
  tightestToolbarPhysicalPx: number
  /** Details pill width calibrated on the dual-panel canvas — fixed across panel toggles. */
  referenceDetailsWidthPx: number
  /** New-workflow typeahead — pin first measured pill width (awaiting + after pick). */
  newWorkflowDetailsPillWidthPx: number
}>

const EMPTY_DETAILS_BASELINE: ToolbarDetailsBaselineState = {
  baselineContentKey: '',
  baselineAvailable: 0,
  frozenDetailsWidth: 0,
  tightestToolbarPhysicalPx: 0,
  referenceDetailsWidthPx: 0,
  newWorkflowDetailsPillWidthPx: 0,
}

/**
 * Width budget for sizing the details pill. While the canvas is obstructed, use the
 * last unobstructed toolbar width so companion panels do not shrink or re-grow the pill.
 */
export function resolveToolbarDetailsBudgetWidth(
  toolbar: HTMLElement,
  contentKey: string,
  canvasObstructed: boolean,
  baselineRef: { current: ToolbarDetailsBaselineState }
): number {
  const current = toolbar.clientWidth
  const state = baselineRef.current

  if (contentKey !== state.baselineContentKey) {
    baselineRef.current = {
      baselineContentKey: contentKey,
      baselineAvailable: canvasObstructed ? state.baselineAvailable : current,
      frozenDetailsWidth: 0,
      tightestToolbarPhysicalPx: 0,
      referenceDetailsWidthPx: 0,
      newWorkflowDetailsPillWidthPx: 0,
    }
  } else if (!canvasObstructed) {
    const prev = state.baselineAvailable
    const baselineAvailable = prev > 0 && current < prev - 8 ? prev : current
    baselineRef.current = { ...baselineRef.current, baselineAvailable }
  }

  if (!canvasObstructed) return current
  const baseline = baselineRef.current.baselineAvailable
  return baseline > 0 ? baseline : current
}

export function resetToolbarDetailsBaseline(baselineRef: { current: ToolbarDetailsBaselineState }): void {
  baselineRef.current = EMPTY_DETAILS_BASELINE
}

/**
 * True when the toolbar host is already narrower than the intrinsic details+actions row.
 * Catches refresh/load with an expanded dock or side panels before companion flags settle.
 */
export function isToolbarCanvasLayoutObstructed(
  physicalAvailable: number,
  rightNeeded: number,
  gap: number,
  leftPreferred: number,
  leftMin: number
): boolean {
  if (physicalAvailable <= 0) return false
  const detailsNeed = Math.max(leftPreferred, leftMin)
  return physicalAvailable + 8 < detailsNeed + rightNeeded + gap
}

/** Content-sized width to remember from an unobstructed canvas (do not grow past this when obstructed). */
export function resolveToolbarFrozenDetailsWidthPx(
  leftPreferred: number,
  leftMin: number,
  detailsBudgetWidth: number,
  rightNeeded: number,
  gap: number
): number {
  return computeDetailsPillWidthPx(detailsBudgetWidth, rightNeeded, gap, leftMin, leftPreferred).leftWidth
}

export function readToolbarPhysicalDetailsMaxPx(physicalAvailable: number, rightNeeded: number, gap: number): number {
  return Math.max(0, Math.floor(physicalAvailable - rightNeeded - gap))
}

/** Matches AddStepPanel inline width (20rem). */
function readAddStepPanelWidthPx(): number {
  const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
  return Math.ceil(20 * root)
}

/** Extra canvas horizontal space when the nav dock expands from icon-only to text labels. */
function readDockCanvasShrinkWhenCollapsedPx(): number {
  const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
  const dock = document.getElementById('docked-masthead')
  if (!dock) return Math.ceil(9 * root)
  const iconRail = Math.ceil(3.5 * root)
  return Math.max(0, dock.offsetWidth - iconRail)
}

export function isTightestBuilderToolbarCanvasLayout(companionPanelsOpen: boolean, dockObstructed: boolean): boolean {
  return companionPanelsOpen && dockObstructed
}

/**
 * Toolbar host width as if expanded nav and Add step are both open (the narrowest builder canvas).
 */
export function resolveTightestToolbarPhysicalPx(
  currentToolbarPhysical: number,
  companionPanelsOpen: boolean,
  dockObstructed: boolean,
  rowGapPx: number,
  baselineRef: { current: ToolbarDetailsBaselineState }
): number {
  if (isTightestBuilderToolbarCanvasLayout(companionPanelsOpen, dockObstructed) && currentToolbarPhysical > 0) {
    baselineRef.current = {
      ...baselineRef.current,
      tightestToolbarPhysicalPx: currentToolbarPhysical,
    }
    return currentToolbarPhysical
  }
  if (baselineRef.current.tightestToolbarPhysicalPx > 0) {
    return baselineRef.current.tightestToolbarPhysicalPx
  }
  let tight = currentToolbarPhysical
  if (!companionPanelsOpen) tight -= readAddStepPanelWidthPx() + rowGapPx
  if (!dockObstructed) tight -= readDockCanvasShrinkWhenCollapsedPx()
  return Math.max(0, Math.floor(tight))
}

/** Details pill width for every obstruction state — sized for the dual-panel canvas. */
export function resolveStandardDetailsPillWidthPx(
  tightToolbarPhysical: number,
  physicalLeftMax: number,
  rightNeeded: number,
  gap: number,
  leftMin: number,
  leftPreferred: number,
  baselineRef: { current: ToolbarDetailsBaselineState },
  isTightestLayout: boolean
): number {
  const tightLeftMax = readToolbarPhysicalDetailsMaxPx(tightToolbarPhysical, rightNeeded, gap)
  const standard = resolveObstructedDetailsPillWidthPx(tightLeftMax, leftMin, leftPreferred)
  const candidate = Math.max(leftMin, Math.min(leftPreferred, standard + STANDARD_DETAILS_PILL_SLACK_PX))
  const previous = baselineRef.current.referenceDetailsWidthPx

  if (isTightestLayout && physicalLeftMax > 0) {
    if (previous > 0) {
      return previous
    }
    const calibrated = Math.max(leftMin, Math.min(candidate, physicalLeftMax))
    baselineRef.current = {
      ...baselineRef.current,
      referenceDetailsWidthPx: calibrated,
    }
    return calibrated
  }

  if (previous > 0) {
    if (candidate > previous) {
      baselineRef.current = {
        ...baselineRef.current,
        referenceDetailsWidthPx: candidate,
      }
      return candidate
    }
    return previous
  }

  baselineRef.current = {
    ...baselineRef.current,
    referenceDetailsWidthPx: candidate,
  }
  return candidate
}

/** Pill width: locked reference from the first wide-canvas layout; never shrinks after that. */
export function resolveAppliedDetailsPillWidthPx(
  referenceCapPx: number,
  leftMin: number,
  leftPreferred: number,
  hugContentPreferred = false
): number {
  if (referenceCapPx > 0) {
    if (hugContentPreferred) {
      return Math.max(leftMin, Math.min(referenceCapPx, leftPreferred))
    }
    return referenceCapPx
  }
  return Math.max(leftMin, leftPreferred)
}

/**
 * Details pill width while obstructed: use the current physical row (updates when a panel
 * closes) without exceeding content preference.
 */
export function resolveObstructedDetailsPillWidthPx(
  physicalLeftMax: number,
  leftMin: number,
  leftPreferred: number
): number {
  if (physicalLeftMax <= 0) return 0
  return Math.max(leftMin, Math.min(leftPreferred, physicalLeftMax))
}

type DetailsDomMeasureSnapshot = Readonly<{
  left: HTMLElement
  name: HTMLElement | null
  project: HTMLElement | null
  input: HTMLInputElement | null
  previousLeft: BoxStyleSnapshot
  previousName: BoxStyleSnapshot | null
  previousProject: BoxStyleSnapshot | null
  projectField: ReturnType<typeof readProjectFieldMaxWidth>
  previousFieldMinWidth: string
  previousInputOverflow: string | null
}>

function captureDetailsDomMeasureSnapshot(left: HTMLElement): DetailsDomMeasureSnapshot {
  const name = left.querySelector<HTMLElement>('[data-testid="builder-workflow-name"]')
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  const input = name?.querySelector('input') ?? null
  const projectField = project ? readProjectFieldMaxWidth(project) : { field: null, maxWidth: '' }
  return {
    left,
    name,
    project,
    input,
    previousLeft: snapshotBoxStyle(left),
    previousName: name ? snapshotBoxStyle(name, true) : null,
    previousProject: project ? snapshotBoxStyle(project, true) : null,
    projectField,
    previousFieldMinWidth: projectField.field?.style.minWidth ?? '',
    previousInputOverflow: input?.style.overflow ?? null,
  }
}

function restoreDetailsDomMeasureSnapshot(
  snapshot: DetailsDomMeasureSnapshot,
  options: Readonly<{ restoreFieldMinWidth: boolean; clearProjectFieldWidth: boolean }>
): void {
  const { left, name, project, input, projectField, previousFieldMinWidth, previousInputOverflow } = snapshot
  restoreBoxStyle(left, snapshot.previousLeft)
  if (name && snapshot.previousName) restoreBoxStyle(name, snapshot.previousName)
  if (input && previousInputOverflow !== null) input.style.overflow = previousInputOverflow
  if (project && snapshot.previousProject) restoreBoxStyle(project, snapshot.previousProject)
  if (!projectField.field) return
  projectField.field.style.maxWidth = projectField.maxWidth
  if (options.restoreFieldMinWidth) {
    projectField.field.style.minWidth = previousFieldMinWidth
  }
  if (options.clearProjectFieldWidth) {
    projectField.field.style.removeProperty('width')
  }
}

/** Width of details chrome with the workflow name but without project name characters. */
function measureDetailsWidthWithoutProjectValue(left: HTMLElement, nameCapPx?: number): number {
  const snapshot = captureDetailsDomMeasureSnapshot(left)
  const { name, project, input, projectField } = snapshot
  const nameWidth = nameCapPx ?? preferredNameWidthPx(name, input)

  setMaxContentBox(left)
  if (name && snapshot.previousName) setFixedBox(name, `${nameWidth}px`)
  if (input) input.style.overflow = 'hidden'
  if (projectField.field && project) {
    if (isQolProjectTypeahead(project)) {
      projectField.field.style.minWidth = '0'
      projectField.field.style.maxWidth = DETAILS_PROJECT_NAME_WIDTH
      projectField.field.style.overflow = 'hidden'
    } else {
      projectField.field.style.maxWidth = '0px'
      projectField.field.style.overflow = 'hidden'
    }
  }

  const measured = left.offsetWidth
  restoreDetailsDomMeasureSnapshot(snapshot, { restoreFieldMinWidth: true, clearProjectFieldWidth: false })
  return measured
}

function readDetailsTitleRowWidthPx(left: HTMLElement): number {
  const titleSlot = left.querySelector<HTMLElement>('[data-testid="builder-title-slot"]')
  if (titleSlot && titleSlot.clientWidth > 0) return titleSlot.clientWidth
  return left.clientWidth
}

function resolveQolWorkflowNameCapPx(left: HTMLElement, nameGlyphPx: number, compactCanvas: boolean): number {
  if (!compactCanvas) return nameGlyphPx
  return Math.min(nameGlyphPx, readChWidthPx(left, QOL_COMPACT_WORKFLOW_NAME_CAP_CH))
}

/** Project name field budget inside an allotted details pill (floor 10ch, cap 32ch). */
function measureProjectNameBudgetPx(left: HTMLElement, _pillWidthPx: number, compactCanvas = false): number {
  const maxProjectPx = readChWidthPx(left, 32)
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  const typeaheadAwaiting = isQolProjectTypeaheadAwaitingSelection(project)
  const typeaheadMinPx = typeaheadAwaiting ? readQolProjectTypeaheadMinPx(left) : 0
  const minProjectPx = Math.max(readChWidthPx(left, compactCanvas ? QOL_COMPACT_PROJECT_MIN_CH : 10), typeaheadMinPx)
  const nameInput = left.querySelector<HTMLInputElement>('[data-testid="builder-workflow-name"] input')
  const nameEl = left.querySelector<HTMLElement>('[data-testid="builder-workflow-name"]')
  const nameGlyphPx = preferredNameWidthPx(nameEl, nameInput)
  const nameCapPx = resolveQolWorkflowNameCapPx(left, nameGlyphPx, compactCanvas)
  const rowWidthPx = readDetailsTitleRowWidthPx(left)
  const chromePx = measureDetailsWidthWithoutProjectValue(left, compactCanvas ? nameCapPx : undefined)
  const available = Math.floor(rowWidthPx - chromePx)
  return Math.max(minProjectPx, Math.min(maxProjectPx, available))
}

function applyTitleSlotMeasureLayout(
  left: HTMLElement,
  nameWidthPx: number,
  projectNameBudgetPx: number
): { titleSlot: HTMLElement | null; restore: () => void } {
  const titleSlot = left.querySelector<HTMLElement>('[data-testid="builder-title-slot"]')
  const name = left.querySelector<HTMLElement>('[data-testid="builder-workflow-name"]')
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  const input = name?.querySelector('input') ?? null
  const field =
    project?.querySelector<HTMLElement>('[data-testid="builder-title-project-value"]') ??
    project?.querySelector<HTMLInputElement>('input')

  const previousName = name ? snapshotBoxStyle(name, true) : null
  const previousProject = project ? snapshotBoxStyle(project, true) : null
  const previousInputOverflow = input?.style.overflow ?? null
  const previousFieldMax = field?.style.maxWidth ?? ''

  if (name && previousName) {
    setFixedBox(name, `${Math.max(1, Math.floor(nameWidthPx))}px`)
    name.style.flex = '0 0 auto'
  }
  if (input) input.style.overflow = 'hidden'
  if (project && previousProject) {
    project.style.removeProperty('width')
    if (isQolProjectTypeahead(project)) {
      project.style.maxWidth = `${readQolProjectTypeaheadOuterMaxPx(left, projectNameBudgetPx)}px`
      project.style.minWidth = '0'
      project.style.overflow = 'visible'
    } else {
      project.style.removeProperty('max-width')
      project.style.minWidth = '0'
      project.style.overflow = 'hidden'
    }
  }
  if (field) {
    if (project && isQolProjectTypeahead(project)) {
      field.style.removeProperty('max-width')
    } else {
      field.style.width = 'fit-content'
      field.style.maxWidth = `${Math.max(0, Math.floor(projectNameBudgetPx))}px`
    }
    field.style.minWidth = '0'
    field.style.boxSizing = 'border-box'
  }

  return {
    titleSlot,
    restore: () => {
      if (name && previousName) restoreBoxStyle(name, previousName)
      if (input && previousInputOverflow !== null) input.style.overflow = previousInputOverflow
      if (project && previousProject) restoreBoxStyle(project, previousProject)
      if (field) {
        field.style.maxWidth = previousFieldMax
        field.style.removeProperty('width')
      }
    },
  }
}

function measureTitleSlotOccupiedWidthPx(left: HTMLElement, nameWidthPx: number, projectNameBudgetPx: number): number {
  const { titleSlot, restore } = applyTitleSlotMeasureLayout(left, nameWidthPx, projectNameBudgetPx)
  if (!titleSlot) {
    restore()
    return 0
  }
  const gapPx = readFlexGapPx(titleSlot)
  const children = [...titleSlot.children] as HTMLElement[]
  let sum = 0
  for (const child of children) {
    sum += child.offsetWidth
  }
  if (children.length > 1) sum += gapPx * (children.length - 1)
  restore()
  return sum
}

export function clearDetailsProjectNameBudget(left: HTMLElement): void {
  const titleSlot = left.querySelector<HTMLElement>('[data-testid="builder-title-slot"]')
  titleSlot?.removeAttribute('data-qol-compact-canvas')
  titleSlot?.removeAttribute('data-qol-project-awaiting')
  titleSlot?.style.removeProperty('--builder-qol-project-name-max')
  titleSlot?.style.removeProperty('--builder-qol-project-typeahead-min')
  titleSlot?.style.removeProperty('--builder-qol-workflow-name-max')
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  if (project) {
    project.style.removeProperty('max-width')
    project.style.removeProperty('min-width')
    project.style.removeProperty('width')
    project.style.removeProperty('overflow')
  }
  const field =
    project?.querySelector<HTMLElement>('[data-testid="builder-title-project-value"]') ??
    project?.querySelector<HTMLInputElement>('input')
  if (field) field.style.removeProperty('max-width')
}

function resolveDetailsWorkflowNameMaxPx(
  newWorkflowTypeahead: boolean,
  savedPlainProject: boolean,
  minNamePx: number,
  nameCapPx: number,
  nameGlyphPx: number,
  rowWidthPx: number,
  projectBudgetForLayoutPx: number,
  chromeWithoutName: number
): number {
  if (newWorkflowTypeahead || savedPlainProject) {
    return Math.max(minNamePx, Math.min(nameCapPx, nameGlyphPx))
  }
  return Math.max(minNamePx, Math.min(nameCapPx, Math.floor(rowWidthPx - projectBudgetForLayoutPx - chromeWithoutName)))
}

function resolveSavedPlainProjectNameMaxPx(
  project: HTMLElement | null,
  appliedBudgetPx: number,
  minProjectPx: number
): number {
  if (!project) return appliedBudgetPx
  const value = project.querySelector<HTMLElement>('[data-testid="builder-title-project-value"]')
  if (!value) return appliedBudgetPx
  const valuePx = Math.ceil(measureProjectValueTextWidthPx(value))
  if (valuePx <= 0) return appliedBudgetPx
  return Math.min(appliedBudgetPx, Math.max(minProjectPx, valuePx))
}

function applyQolTitleSlotLayoutVars(
  titleSlot: HTMLElement | null,
  typeaheadAwaiting: boolean,
  projectNameMaxPx: number,
  appliedBudgetPx: number,
  nameMaxPx: number
): void {
  if (!titleSlot) return
  if (typeaheadAwaiting) {
    titleSlot.setAttribute('data-qol-project-awaiting', '')
  } else {
    titleSlot.removeAttribute('data-qol-project-awaiting')
  }
  titleSlot.style.setProperty('--builder-qol-project-name-max', `${projectNameMaxPx}px`)
  if (typeaheadAwaiting) {
    titleSlot.style.setProperty('--builder-qol-project-typeahead-min', `${appliedBudgetPx}px`)
  } else {
    titleSlot.style.removeProperty('--builder-qol-project-typeahead-min')
  }
  titleSlot.style.setProperty('--builder-qol-workflow-name-max', `${nameMaxPx}px`)
}

function applyQolProjectFieldDomLayout(
  left: HTMLElement,
  project: HTMLElement | null,
  typeahead: boolean,
  typeaheadAwaiting: boolean,
  appliedBudgetPx: number
): void {
  if (!project) return
  if (typeaheadAwaiting) {
    project.style.removeProperty('width')
    project.style.removeProperty('max-width')
    project.style.minWidth = '0'
    project.style.overflow = 'visible'
    const field = project.querySelector<HTMLInputElement>('input')
    if (field) {
      field.style.width = 'auto'
      field.style.maxWidth = `${appliedBudgetPx}px`
      field.style.minWidth = '0'
      field.style.boxSizing = 'border-box'
    }
    return
  }
  if (typeahead) {
    project.style.removeProperty('width')
    project.style.maxWidth = `${readQolProjectTypeaheadOuterMaxPx(left, appliedBudgetPx)}px`
    project.style.minWidth = '0'
    project.style.overflow = 'visible'
    const field = project.querySelector<HTMLInputElement>('input')
    if (field) {
      field.style.removeProperty('max-width')
      field.style.minWidth = '0'
      field.style.boxSizing = 'border-box'
    }
    return
  }
  project.style.removeProperty('width')
  project.style.removeProperty('max-width')
  project.style.minWidth = '0'
  project.style.overflow = 'visible'
  const field = project.querySelector<HTMLElement>('[data-testid="builder-title-project-value"]')
  if (field) {
    field.style.removeProperty('max-width')
    field.style.removeProperty('width')
    field.style.minWidth = '0'
    field.style.boxSizing = 'border-box'
  }
}

export function applyDetailsProjectNameBudget(left: HTMLElement, pillWidthPx: number, compactCanvas = false): void {
  const titleSlot = left.querySelector<HTMLElement>('[data-testid="builder-title-slot"]')
  const name = left.querySelector<HTMLElement>('[data-testid="builder-workflow-name"]')
  const input = name?.querySelector('input') ?? null
  const nameGlyphPx = preferredNameWidthPx(name, input)
  const nameCapPx = resolveQolWorkflowNameCapPx(left, nameGlyphPx, compactCanvas)
  const minNamePx = readChWidthPx(left, 8)
  const rowWidthPx = readDetailsTitleRowWidthPx(left)
  const budgetPx = measureProjectNameBudgetPx(left, pillWidthPx, compactCanvas)
  const chromePx = measureDetailsWidthWithoutProjectValue(left, nameCapPx)
  const chromeWithoutName = Math.max(0, chromePx - nameCapPx)
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  const typeahead = isQolProjectTypeahead(project)
  const typeaheadAwaiting = isQolProjectTypeaheadAwaitingSelection(project)
  const newWorkflowTypeahead = Boolean(titleSlot?.hasAttribute('data-qol-new-workflow-typeahead'))
  const stableTypeaheadBudgetPx = readChWidthPx(titleSlot ?? left, 32)
  const projectBudgetForLayoutPx = newWorkflowTypeahead && typeahead ? stableTypeaheadBudgetPx : budgetPx
  const appliedBudgetPx = newWorkflowTypeahead && typeahead ? stableTypeaheadBudgetPx : budgetPx

  const savedPlainProject = !newWorkflowTypeahead && !typeahead
  const minProjectPx = Math.max(
    readChWidthPx(left, compactCanvas ? QOL_COMPACT_PROJECT_MIN_CH : 10),
    typeaheadAwaiting ? readQolProjectTypeaheadMinPx(left) : 0
  )
  const projectNameMaxPx = savedPlainProject
    ? resolveSavedPlainProjectNameMaxPx(project, appliedBudgetPx, minProjectPx)
    : appliedBudgetPx
  const projectLayoutBudgetPx = savedPlainProject ? projectNameMaxPx : projectBudgetForLayoutPx
  let nameMaxPx = resolveDetailsWorkflowNameMaxPx(
    newWorkflowTypeahead,
    savedPlainProject,
    minNamePx,
    nameCapPx,
    nameGlyphPx,
    rowWidthPx,
    projectBudgetForLayoutPx,
    chromeWithoutName
  )
  const slackPx = rowWidthPx - measureTitleSlotOccupiedWidthPx(left, nameMaxPx, projectLayoutBudgetPx)
  if (slackPx > 0 && !newWorkflowTypeahead && typeahead) {
    nameMaxPx = Math.min(nameCapPx, nameMaxPx + Math.ceil(slackPx))
  }
  applyQolTitleSlotLayoutVars(titleSlot, typeaheadAwaiting, projectNameMaxPx, appliedBudgetPx, nameMaxPx)
  applyQolProjectFieldDomLayout(left, project, typeahead, typeaheadAwaiting, appliedBudgetPx)
  if (compactCanvas) {
    titleSlot?.setAttribute('data-qol-compact-canvas', '')
  } else {
    titleSlot?.removeAttribute('data-qol-compact-canvas')
  }
}

export function computeDetailsPillWidthPx(
  budgetWidth: number,
  rightNeeded: number,
  gap: number,
  leftMin: number,
  leftPreferred: number
): Readonly<{ leftMax: number; leftWidth: number }> {
  const leftMax = Math.max(0, Math.floor(budgetWidth - rightNeeded - gap))
  const leftWidth = Math.min(leftMax, Math.max(leftMin, leftPreferred))
  return { leftMax, leftWidth }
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
  if (project && previousProject) {
    setFixedBox(
      project,
      isQolProjectTypeahead(project) ? DETAILS_PROJECT_TYPEAHEAD_STUB_WIDTH : DETAILS_PROJECT_MIN_WIDTH
    )
  }

  const measured = left.offsetWidth

  restoreBoxStyle(left, previousLeft)
  if (name && previousName) restoreBoxStyle(name, previousName)
  if (project && previousProject) restoreBoxStyle(project, previousProject)

  return measured
}

function isQolProjectTypeahead(project: HTMLElement | null): boolean {
  if (!project) return false
  return (
    project.querySelector('[data-testid="builder-title-project-value"]') === null &&
    project.querySelector('input') !== null
  )
}

function isQolProjectTypeaheadAwaitingSelection(project: HTMLElement | null): boolean {
  if (!isQolProjectTypeahead(project)) return false
  const input = project?.querySelector('input')
  if (!input) return true
  const value = input.value.trim()
  return value === '' || value === QOL_PROJECT_TYPEAHEAD_PLACEHOLDER
}

function readQolProjectTypeaheadChevronReservePx(left: HTMLElement): number {
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  const caretButton = project?.querySelector<HTMLElement>(
    '.pf-v6-c-menu-toggle.pf-m-typeahead .pf-v6-c-menu-toggle__button'
  )
  const probe = project?.querySelector('input') ?? project ?? left
  const floorPx = Math.ceil(readChWidthPx(probe, QOL_PROJECT_TYPEAHEAD_CHEVRON_MIN_CH))
  if (caretButton && caretButton.offsetWidth > 0) {
    return Math.max(caretButton.offsetWidth, floorPx)
  }
  return floorPx
}

function readQolProjectTypeaheadMinPx(left: HTMLElement): number {
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  const input = project?.querySelector('input')
  const probe = input ?? project ?? left
  return readChWidthPx(probe, QOL_PROJECT_TYPEAHEAD_MIN_CH) + readQolProjectTypeaheadChevronReservePx(left)
}

function readQolProjectTypeaheadOuterMaxPx(left: HTMLElement, nameBudgetPx: number): number {
  const projectLabelPx = readChWidthPx(left, 9)
  return (
    Math.max(0, Math.floor(nameBudgetPx)) +
    projectLabelPx +
    readQolProjectTypeaheadChevronReservePx(left) +
    QOL_NEW_WORKFLOW_PILL_END_CLIP_PAD_PX
  )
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

function hugProjectForPreferredMeasure(left: HTMLElement, project: HTMLElement, field: HTMLElement | null): void {
  project.style.flex = '0 0 auto'
  project.style.width = 'max-content'
  project.style.minWidth = '0'
  project.style.maxWidth = 'none'
  project.style.overflow = 'visible'
  if (field) {
    const nameBudgetPx = readChWidthPx(left, 32)
    field.style.width = 'fit-content'
    field.style.maxWidth = `${nameBudgetPx}px`
    field.style.minWidth = '0'
  }
}

/** QoL new-workflow typeahead — same project column width while awaiting or after pick. */
function applyStableQolTypeaheadProjectForMeasure(
  left: HTMLElement,
  project: HTMLElement,
  field: HTMLElement | null
): void {
  const stableBudgetPx = readChWidthPx(left, 32)
  const outerPx = readQolProjectTypeaheadOuterMaxPx(left, stableBudgetPx)
  project.style.flex = '0 0 auto'
  project.style.width = `${outerPx}px`
  project.style.minWidth = '0'
  project.style.maxWidth = `${outerPx}px`
  project.style.overflow = 'visible'
  if (field) {
    field.style.maxWidth = DETAILS_PROJECT_NAME_WIDTH
    field.style.minWidth = '0'
  }
}

export function isQolNewWorkflowTypeaheadPill(left: HTMLElement): boolean {
  return isQolProjectTypeahead(left.querySelector('[data-testid="builder-title-project"]'))
}

function readHorizontalPaddingPx(el: HTMLElement): number {
  const style = getComputedStyle(el)
  return (Number.parseFloat(style.paddingInlineStart) || 0) + (Number.parseFloat(style.paddingInlineEnd) || 0)
}

function measureTitleSlotRowWidthPx(left: HTMLElement, nameWidthPx: number, projectNameBudgetPx: number): number {
  const { titleSlot, restore } = applyTitleSlotMeasureLayout(left, nameWidthPx, projectNameBudgetPx)
  if (!titleSlot) {
    restore()
    return 0
  }
  const gapPx = readFlexGapPx(titleSlot)
  const children = [...titleSlot.children] as HTMLElement[]
  let sum = 0
  for (const child of children) {
    sum += child.offsetWidth
  }
  if (children.length > 1) sum += gapPx * (children.length - 1)
  restore()
  return sum
}

export function measureNewWorkflowTypeaheadDetailsPreferredWidth(left: HTMLElement): number {
  if (!isQolNewWorkflowTypeaheadPill(left)) {
    return measureDetailsPreferredWidth(left)
  }
  const name = left.querySelector<HTMLElement>('[data-testid="builder-workflow-name"]')
  const input = name?.querySelector('input') ?? null
  const nameGlyphPx = preferredNameWidthPx(name, input)
  const nameCapPx = resolveQolWorkflowNameCapPx(left, nameGlyphPx, true)
  const minNamePx = readChWidthPx(left, 8)
  const nameWidthPx = Math.max(minNamePx, Math.min(nameCapPx, nameGlyphPx))
  const stableProjectBudgetPx = readChWidthPx(left, 32)
  const titleRowPx = measureTitleSlotRowWidthPx(left, nameWidthPx, stableProjectBudgetPx)
  const body = left.firstElementChild instanceof HTMLElement ? left.firstElementChild : null
  const bodyPaddingPx = body ? readHorizontalPaddingPx(body) : 0
  return titleRowPx + bodyPaddingPx + QOL_NEW_WORKFLOW_PILL_END_CLIP_PAD_PX
}

function preferredNameWidthPx(name: HTMLElement | null, input: HTMLInputElement | null): number {
  const contentWidth = input ? measureNameInputContentWidth(input) : 0
  const nameMinPx = name ? readChWidthPx(name, 8) : 0
  return Math.max(nameMinPx, contentWidth, 1)
}

function resolvePreferredMeasureNameWidthPx(
  left: HTMLElement,
  name: HTMLElement | null,
  input: HTMLInputElement | null,
  compactCanvas: boolean
): number {
  const nameGlyphPx = preferredNameWidthPx(name, input)
  const nameMinPx = name ? readChWidthPx(name, 8) : 0
  if (!compactCanvas) {
    return Math.max(nameMinPx, nameGlyphPx)
  }
  const nameCapPx = resolveQolWorkflowNameCapPx(left, nameGlyphPx, true)
  return Math.max(nameMinPx, Math.min(nameCapPx, nameGlyphPx))
}

function measureProjectValueTextWidthPx(valueEl: HTMLElement): number {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) return 0
  const style = getComputedStyle(valueEl)
  ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].filter(Boolean).join(' ')
  const text = valueEl.textContent?.trim() ?? ''
  return text ? ctx.measureText(text).width : 0
}

/** Saved workflow with both names longer than the QoL ellipsis budgets uses the standard reference pill. */
export function shouldHugSavedQolDetailsPill(left: HTMLElement, layoutObstructed: boolean): boolean {
  if (layoutObstructed) return false
  const name = left.querySelector<HTMLElement>('[data-testid="builder-workflow-name"]')
  const input = name?.querySelector('input') ?? null
  const nameGlyphPx = preferredNameWidthPx(name, input)
  const nameCapPx = resolveQolWorkflowNameCapPx(left, nameGlyphPx, true)
  const workflowExceedsCap = nameGlyphPx > nameCapPx + 1

  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  if (!project || isQolProjectTypeahead(project)) return true
  const value = project.querySelector<HTMLElement>('[data-testid="builder-title-project-value"]')
  if (!value) return !workflowExceedsCap
  const projectCapPx = readChWidthPx(left, 32)
  const projectExceedsCap = measureProjectValueTextWidthPx(value) > projectCapPx + 1

  if (workflowExceedsCap && projectExceedsCap) return false
  return true
}

/**
 * Preferred details pill width: workflow name content + hugged project (capped name budget).
 * Sets the name box to the glyph width in px (overflow hidden) so the pill grows/shrinks with
 * the name without revealing full text in the focused input (avoids caret flash).
 */
export function measureDetailsPreferredWidth(left: HTMLElement, compactCanvas = false): number {
  const snapshot = captureDetailsDomMeasureSnapshot(left)
  const { name, project, input, projectField } = snapshot
  const nameWidth = resolvePreferredMeasureNameWidthPx(left, name, input, compactCanvas)

  setMaxContentBox(left)
  if (name && snapshot.previousName) setFixedBox(name, `${nameWidth}px`)
  if (input) input.style.overflow = 'hidden'
  if (project && snapshot.previousProject) {
    if (isQolProjectTypeahead(project)) {
      applyStableQolTypeaheadProjectForMeasure(left, project, projectField.field)
    } else {
      hugProjectForPreferredMeasure(left, project, projectField.field)
    }
  }

  const measured = left.offsetWidth
  restoreDetailsDomMeasureSnapshot(snapshot, { restoreFieldMinWidth: false, clearProjectFieldWidth: true })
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
  detailsBudgetWidth: number
  rightNeeded: number
  gap: number
  leftMin: number
  leftPreferred: number
  frozenDetailsWidth: number | null
  compactCanvas: boolean
}>

export type ApplyDetailsPillLayoutParams = Readonly<{
  node: HTMLElement
  left: HTMLElement
  right: HTMLElement
  stackedClassName: string
  args: ApplyDetailsLayoutArgs
}>

function applyDefiniteDetailsPillWidth(left: HTMLElement, widthPx: number, leftMin: number): void {
  const floored = Math.max(1, Math.floor(widthPx))
  left.style.flex = `0 0 ${floored}px`
  left.style.width = `${floored}px`
  left.style.minWidth = `${Math.min(leftMin, floored)}px`
  left.style.maxWidth = `${floored}px`
}

function readTitleSlotLayoutPxVar(titleSlot: HTMLElement, cssVar: string): number {
  const parsed = Number.parseInt(titleSlot.style.getPropertyValue(cssVar), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function isSavedPlainDetailsPill(left: HTMLElement): boolean {
  if (isQolNewWorkflowTypeaheadPill(left)) return false
  const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')
  return Boolean(project && !isQolProjectTypeahead(project))
}

function measureSavedDetailsPillContentWidthPx(left: HTMLElement): number {
  const titleSlot = left.querySelector<HTMLElement>('[data-testid="builder-title-slot"]')
  if (!titleSlot) return 0
  const nameMaxPx = readTitleSlotLayoutPxVar(titleSlot, '--builder-qol-workflow-name-max')
  const projectBudgetPx = readTitleSlotLayoutPxVar(titleSlot, '--builder-qol-project-name-max')
  if (nameMaxPx <= 0 || projectBudgetPx <= 0) return 0
  const occupied = measureTitleSlotOccupiedWidthPx(left, nameMaxPx, projectBudgetPx)
  const body = left.firstElementChild instanceof HTMLElement ? left.firstElementChild : null
  const bodyPaddingPx = body ? readHorizontalPaddingPx(body) : 0
  return Math.max(0, Math.floor(occupied + bodyPaddingPx))
}

function snapSavedPlainDetailsPillToContent(
  left: HTMLElement,
  leftMin: number,
  initialWidthPx: number,
  compactCanvas: boolean
): void {
  let widthPx = initialWidthPx
  for (let pass = 0; pass < 2; pass += 1) {
    applyDefiniteDetailsPillWidth(left, widthPx, leftMin)
    applyDetailsProjectNameBudget(left, widthPx, compactCanvas)
    const contentPx = measureSavedDetailsPillContentWidthPx(left)
    if (contentPx <= leftMin || contentPx >= widthPx - 1) return
    widthPx = Math.max(leftMin, contentPx)
  }
}

export function applyDetailsPillLayout({ left, right, args }: ApplyDetailsPillLayoutParams): void {
  const {
    shouldStack,
    detailsBudgetWidth,
    rightNeeded,
    gap,
    leftMin,
    leftPreferred,
    frozenDetailsWidth,
    compactCanvas,
  } = args
  right.style.maxWidth = ''
  right.style.width = ''
  clearDetailsProjectNameBudget(left)
  if (frozenDetailsWidth !== null) {
    applyDefiniteDetailsPillWidth(left, frozenDetailsWidth, leftMin)
    left.style.overflow = 'hidden'
    applyDetailsProjectNameBudget(left, frozenDetailsWidth, compactCanvas)
    if (isSavedPlainDetailsPill(left) && shouldHugSavedQolDetailsPill(left, false)) {
      snapSavedPlainDetailsPillToContent(left, leftMin, frozenDetailsWidth, compactCanvas)
    }
    return
  }
  if (shouldStack) {
    left.style.flex = ''
    left.style.maxWidth = '100%'
    left.style.minWidth = ''
    left.style.width = '100%'
    left.style.overflow = 'hidden'
    const stackedWidth = Math.floor(left.getBoundingClientRect().width) || left.offsetWidth
    if (stackedWidth > 0) applyDetailsProjectNameBudget(left, stackedWidth, compactCanvas)
    return
  }
  const { leftMax, leftWidth } = computeDetailsPillWidthPx(detailsBudgetWidth, rightNeeded, gap, leftMin, leftPreferred)
  left.style.flex = ''
  left.style.maxWidth = `${leftMax}px`
  left.style.minWidth = `${leftMin}px`
  left.style.width = `${leftWidth}px`
  left.style.overflow = 'hidden'
  applyDetailsProjectNameBudget(left, leftWidth, compactCanvas)
}
