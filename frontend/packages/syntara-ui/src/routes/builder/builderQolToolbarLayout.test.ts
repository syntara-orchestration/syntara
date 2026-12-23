import { beforeEach, describe, expect, it, vi } from 'vitest'

import styles from './BuilderQolFloatingToolbar.module.css'
import {
  applyDetailsProjectNameBudget,
  applyDetailsPillLayout,
  isToolbarCanvasLayoutObstructed,
  resolveToolbarDetailsBudgetWidth,
  resolveObstructedDetailsPillWidthPx,
  resolveAppliedDetailsPillWidthPx,
  resolveStandardDetailsPillWidthPx,
  resolveTightestToolbarPhysicalPx,
  resolveToolbarFrozenDetailsWidthPx,
  shouldHugSavedQolDetailsPill,
} from './builderQolToolbarLayout'

function buildSavedDetailsPill(left: HTMLElement, workflowName: string, projectName: string): void {
  left.innerHTML = `
    <div data-testid="builder-title-slot">
      <div data-testid="builder-workflow-name"><input value="${workflowName}" /></div>
      <div data-testid="builder-title-project">
        <span data-testid="builder-title-project-value">${projectName}</span>
      </div>
    </div>
  `
}

describe('shouldHugSavedQolDetailsPill', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: (text: string) => ({ width: text.length * 8 }),
      font: '',
    } as unknown as CanvasRenderingContext2D)
  })

  it('returns false when both workflow and project names exceed QoL ellipsis budgets', () => {
    const left = document.createElement('div')
    buildSavedDetailsPill(left, `workflow-${'n'.repeat(80)}`, `project-${'p'.repeat(80)}`)
    expect(shouldHugSavedQolDetailsPill(left, false)).toBe(false)
  })

  it('returns true for shorter saved workflow and project names', () => {
    const left = document.createElement('div')
    buildSavedDetailsPill(left, 'WF1', 'default')
    expect(shouldHugSavedQolDetailsPill(left, false)).toBe(true)
  })

  it('returns false when the canvas layout is obstructed', () => {
    const left = document.createElement('div')
    buildSavedDetailsPill(left, 'WF1', 'default')
    expect(shouldHugSavedQolDetailsPill(left, true)).toBe(false)
  })
})

describe('resolveToolbarDetailsBudgetWidth', () => {
  it('keeps unobstructed width while obstructed', () => {
    const baselineRef = {
      current: {
        baselineContentKey: '',
        baselineAvailable: 0,
        frozenDetailsWidth: 0,
        tightestToolbarPhysicalPx: 0,
        referenceDetailsWidthPx: 0,
        newWorkflowDetailsPillWidthPx: 0,
      },
    }
    const toolbar = document.createElement('div')
    let clientWidth = 480
    Object.defineProperty(toolbar, 'clientWidth', {
      configurable: true,
      get: () => clientWidth,
    })

    expect(resolveToolbarDetailsBudgetWidth(toolbar, 'wf', false, baselineRef)).toBe(480)
    clientWidth = 160
    expect(resolveToolbarDetailsBudgetWidth(toolbar, 'wf', true, baselineRef)).toBe(480)
  })
})

describe('isToolbarCanvasLayoutObstructed', () => {
  it('is true when the host is narrower than intrinsic details plus actions', () => {
    expect(isToolbarCanvasLayoutObstructed(320, 220, 16, 240, 180)).toBe(true)
    expect(isToolbarCanvasLayoutObstructed(640, 220, 16, 240, 180)).toBe(false)
  })
})

describe('resolveToolbarFrozenDetailsWidthPx', () => {
  it('uses the budgeted content width on an unobstructed canvas', () => {
    expect(resolveToolbarFrozenDetailsWidthPx(240, 180, 640, 220, 16)).toBe(240)
  })
})

describe('resolveObstructedDetailsPillWidthPx', () => {
  it('sizes to the physical row and can grow when the canvas widens', () => {
    expect(resolveObstructedDetailsPillWidthPx(180, 160, 240)).toBe(180)
    expect(resolveObstructedDetailsPillWidthPx(280, 160, 240)).toBe(240)
    expect(resolveObstructedDetailsPillWidthPx(280, 160, 200)).toBe(200)
  })
})

describe('resolveTightestToolbarPhysicalPx', () => {
  it('records and returns toolbar width at the dual-panel layout', () => {
    const baselineRef = {
      current: {
        baselineContentKey: '',
        baselineAvailable: 0,
        frozenDetailsWidth: 0,
        tightestToolbarPhysicalPx: 0,
        referenceDetailsWidthPx: 0,
        newWorkflowDetailsPillWidthPx: 0,
      },
    }
    expect(resolveTightestToolbarPhysicalPx(240, true, true, 8, baselineRef)).toBe(240)
    expect(baselineRef.current.tightestToolbarPhysicalPx).toBe(240)
  })
})

describe('resolveAppliedDetailsPillWidthPx', () => {
  it('keeps the locked reference width regardless of remeasured content', () => {
    expect(resolveAppliedDetailsPillWidthPx(320, 160, 280)).toBe(320)
    expect(resolveAppliedDetailsPillWidthPx(320, 160, 200)).toBe(320)
  })

  it('shrinks toward content when hugging is enabled', () => {
    expect(resolveAppliedDetailsPillWidthPx(320, 160, 280, true)).toBe(280)
    expect(resolveAppliedDetailsPillWidthPx(320, 160, 200, true)).toBe(200)
    expect(resolveAppliedDetailsPillWidthPx(320, 160, 140, true)).toBe(160)
  })
})

describe('resolveStandardDetailsPillWidthPx', () => {
  it('keeps a calibrated reference width when the canvas is wider than dual-panel', () => {
    const baselineRef = {
      current: {
        baselineContentKey: '',
        baselineAvailable: 0,
        frozenDetailsWidth: 0,
        tightestToolbarPhysicalPx: 0,
        referenceDetailsWidthPx: 0,
        newWorkflowDetailsPillWidthPx: 0,
      },
    }
    expect(resolveStandardDetailsPillWidthPx(400, 520, 220, 16, 160, 280, baselineRef, false)).toBe(256)
    baselineRef.current.referenceDetailsWidthPx = 240
    expect(resolveStandardDetailsPillWidthPx(640, 900, 220, 16, 160, 280, baselineRef, false)).toBe(280)
    baselineRef.current.referenceDetailsWidthPx = 280
    expect(resolveStandardDetailsPillWidthPx(640, 900, 220, 16, 160, 280, baselineRef, false)).toBe(280)
  })

  it('calibrates the reference on the dual-panel layout when none was stored yet', () => {
    const baselineRef = {
      current: {
        baselineContentKey: '',
        baselineAvailable: 0,
        frozenDetailsWidth: 0,
        tightestToolbarPhysicalPx: 0,
        referenceDetailsWidthPx: 0,
        newWorkflowDetailsPillWidthPx: 0,
      },
    }
    expect(resolveStandardDetailsPillWidthPx(400, 164, 220, 16, 160, 280, baselineRef, true)).toBe(164)
    expect(baselineRef.current.referenceDetailsWidthPx).toBe(164)
  })

  it('does not shrink a reference established on a wide canvas', () => {
    const baselineRef = {
      current: {
        baselineContentKey: '',
        baselineAvailable: 0,
        frozenDetailsWidth: 0,
        tightestToolbarPhysicalPx: 0,
        referenceDetailsWidthPx: 280,
        newWorkflowDetailsPillWidthPx: 0,
      },
    }
    expect(resolveStandardDetailsPillWidthPx(400, 120, 220, 16, 160, 200, baselineRef, true)).toBe(280)
    expect(baselineRef.current.referenceDetailsWidthPx).toBe(280)
  })
})

describe('applyDetailsProjectNameBudget', () => {
  it('reserves enough width for the new-workflow project typeahead', () => {
    const left = document.createElement('div')
    left.innerHTML = `
      <div data-testid="builder-title-slot" style="width: 400px; display: flex; gap: 8px">
        <div data-testid="builder-workflow-name"><input value="new-workflow-1" /></div>
        <div data-testid="builder-title-project">
          <input placeholder="Select a project" value="Select a project" />
        </div>
      </div>
    `
    const titleSlot = left.querySelector<HTMLElement>('[data-testid="builder-title-slot"]')!
    Object.defineProperty(titleSlot, 'clientWidth', { configurable: true, value: 400 })

    applyDetailsProjectNameBudget(left, 400, true)

    expect(titleSlot.hasAttribute('data-qol-project-awaiting')).toBe(true)
    const typeaheadMin = Number.parseInt(titleSlot.style.getPropertyValue('--builder-qol-project-typeahead-min'), 10)
    expect(typeaheadMin).toBeGreaterThan(100)
    const projectNameMax = Number.parseInt(titleSlot.style.getPropertyValue('--builder-qol-project-name-max'), 10)
    expect(projectNameMax).toBeGreaterThanOrEqual(typeaheadMin)
    const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')!
    expect(project.style.overflow).toBe('visible')
    const input = project.querySelector('input')!
    expect(Number.parseInt(input.style.maxWidth, 10)).toBe(projectNameMax)
  })

  it('caps selected typeahead values like saved project text', () => {
    const left = document.createElement('div')
    left.innerHTML = `
      <div data-testid="builder-title-slot" style="width: 400px; display: flex; gap: 8px">
        <div data-testid="builder-workflow-name"><input value="new-workflow-1" /></div>
        <div data-testid="builder-title-project">
          <input value="wf-long-name-22-chars-here" />
        </div>
      </div>
    `
    const titleSlot = left.querySelector<HTMLElement>('[data-testid="builder-title-slot"]')!
    Object.defineProperty(titleSlot, 'clientWidth', { configurable: true, value: 400 })

    applyDetailsProjectNameBudget(left, 400, true)

    expect(titleSlot.hasAttribute('data-qol-project-awaiting')).toBe(false)
    expect(titleSlot.style.getPropertyValue('--builder-qol-project-typeahead-min')).toBe('')
    const project = left.querySelector<HTMLElement>('[data-testid="builder-title-project"]')!
    expect(project.style.overflow).toBe('visible')
    expect(project.style.maxWidth).not.toBe('')
    const input = project.querySelector('input')!
    expect(input.style.minWidth).toMatch(/^0(px)?$/)
  })

  it('sets stable project and workflow name budgets from the title row', () => {
    const left = document.createElement('div')
    left.innerHTML = `
      <div data-testid="builder-title-slot" style="width: 400px; display: flex; gap: 8px">
        <div data-testid="builder-workflow-name"><input value="WF1" /></div>
        <div data-testid="builder-title-project">
          <span data-testid="builder-title-project-value">default</span>
        </div>
      </div>
    `
    const titleSlot = left.querySelector<HTMLElement>('[data-testid="builder-title-slot"]')!
    Object.defineProperty(titleSlot, 'clientWidth', { configurable: true, value: 400 })

    applyDetailsProjectNameBudget(left, 400, false)

    expect(titleSlot.style.getPropertyValue('--builder-qol-project-name-max')).not.toBe('')
    expect(titleSlot.style.getPropertyValue('--builder-qol-workflow-name-max')).not.toBe('')
  })
})

describe('applyDetailsPillLayout', () => {
  it('keeps a frozen pixel width when stacked instead of stretching to 100%', () => {
    const node = document.createElement('div')
    const left = document.createElement('div')
    left.className = styles.toolbarGroupLeft
    const right = document.createElement('div')
    node.append(left, right)

    applyDetailsPillLayout({
      node,
      left,
      right,
      stackedClassName: styles.toolbarRowStacked,
      args: {
        shouldStack: true,
        detailsBudgetWidth: 320,
        rightNeeded: 220,
        gap: 16,
        leftMin: 180,
        leftPreferred: 240,
        frozenDetailsWidth: 240,
        compactCanvas: false,
      },
    })

    expect(left.style.width).toBe('240px')
    expect(left.style.maxWidth).toBe('240px')
    expect(left.style.flex).toBe('0 0 240px')
  })
})
