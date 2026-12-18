import patternFlyBaseCss from '@patternfly/react-core/dist/styles/base.css?raw'
import { ExecutorTypeEnum } from '@syntara/contracts'
import { describe, expect, it } from 'vitest'

import { FlowNodeType } from '../../../constants/nodeTypes'
import { RegistryStepId } from '../../../constants/registryStepIds'

import { DetectedExecutorType } from './nodes/common/detectTaskExecutorType'
import { getAddStepPanelColor, getStepTypeColor, STEP_TYPE_COLORS, type StepTypeColorKey } from './stepTypeColors'

const PF_LIGHT_STEP_SURFACE_VAR = '--pf-t--global--background--color--floating--default'
const MIN_NON_TEXT_ACCENT_CONTRAST = 3
const PF_LIGHT_NONSTATUS_VAR_RE = /^light-dark\(\s*var\(--pf-t--global--color--nonstatus--([^)]+)\)\s*,/

function parseHexColor(hex: string): [number, number, number] {
  const normalized = hex.replace('#', '')
  if (normalized.length !== 6) {
    throw new Error(`Expected 6-digit hex, got ${hex}`)
  }
  const r = Number.parseInt(normalized.slice(0, 2), 16)
  const g = Number.parseInt(normalized.slice(2, 4), 16)
  const b = Number.parseInt(normalized.slice(4, 6), 16)
  return [r, g, b]
}

function channelRelativeLuminance(channel: number): number {
  const s = channel / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexColor(hex).map(channelRelativeLuminance)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const fg = relativeLuminance(foregroundHex)
  const bg = relativeLuminance(backgroundHex)
  const lighter = Math.max(fg, bg)
  const darker = Math.min(fg, bg)
  return (lighter + 0.05) / (darker + 0.05)
}

function extractPlainRootBlockBodies(css: string): string[] {
  const blocks: string[] = []
  const rootToken = ':root'
  let cursor = 0
  while (cursor < css.length) {
    const rootIndex = css.indexOf(rootToken, cursor)
    if (rootIndex === -1) {
      break
    }
    let braceIndex = rootIndex + rootToken.length
    while (braceIndex < css.length && /\s/.test(css[braceIndex])) {
      braceIndex += 1
    }
    const selectorTail = css.slice(rootIndex + rootToken.length, braceIndex).trim()
    if (selectorTail.startsWith(':')) {
      cursor = rootIndex + rootToken.length
      continue
    }
    if (css[braceIndex] !== '{') {
      cursor = rootIndex + 1
      continue
    }
    braceIndex += 1
    let depth = 1
    const bodyStart = braceIndex
    while (braceIndex < css.length && depth > 0) {
      const ch = css[braceIndex]
      if (ch === '{') {
        depth += 1
      } else if (ch === '}') {
        depth -= 1
      }
      braceIndex += 1
    }
    blocks.push(css.slice(bodyStart, braceIndex - 1))
    cursor = braceIndex
  }
  return blocks
}

function parsePatternFlyLightCustomProperties(css: string): Map<string, string> {
  const variables = new Map<string, string>()
  for (const block of extractPlainRootBlockBodies(css)) {
    const declarationPattern = /(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g
    let match = declarationPattern.exec(block)
    while (match) {
      variables.set(match[1], match[2].trim())
      match = declarationPattern.exec(block)
    }
  }
  return variables
}

function resolvePatternFlyVarToHex(varName: string, variables: Map<string, string>, seen = new Set<string>()): string {
  if (seen.has(varName)) {
    throw new Error(`Circular PatternFly variable reference at ${varName}`)
  }
  seen.add(varName)
  const raw = variables.get(varName)
  if (!raw) {
    throw new Error(`Missing PatternFly variable ${varName}`)
  }
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) {
    return raw.toLowerCase()
  }
  const varRef = /^var\((--[^)]+)\)$/.exec(raw)
  if (varRef) {
    return resolvePatternFlyVarToHex(varRef[1], variables, seen)
  }
  throw new Error(`Unsupported PatternFly variable value for ${varName}: ${raw}`)
}

function lightModeNonstatusVarName(lightDarkAccent: string): string {
  const match = PF_LIGHT_NONSTATUS_VAR_RE.exec(lightDarkAccent)
  if (!match) {
    throw new Error(`Expected light-dark() with light nonstatus var, got ${lightDarkAccent}`)
  }
  return `--pf-t--global--color--nonstatus--${match[1]}`
}

const patternFlyLightVariables = parsePatternFlyLightCustomProperties(patternFlyBaseCss)
const lightStepSurfaceHex = resolvePatternFlyVarToHex(PF_LIGHT_STEP_SURFACE_VAR, patternFlyLightVariables)

describe('getStepTypeColor', () => {
  it('returns trigger color for trigger step type', () => {
    expect(getStepTypeColor(FlowNodeType.TRIGGER)).toBe(STEP_TYPE_COLORS.trigger)
  })

  it('returns approval color for approval step type', () => {
    expect(getStepTypeColor(FlowNodeType.APPROVAL)).toBe(STEP_TYPE_COLORS.approval)
  })

  it('returns logic color for condition, loop, converge', () => {
    expect(getStepTypeColor(FlowNodeType.CONDITION)).toBe(STEP_TYPE_COLORS.logic)
    expect(getStepTypeColor(FlowNodeType.LOOP)).toBe(STEP_TYPE_COLORS.logic)
    expect(getStepTypeColor(FlowNodeType.CONVERGE)).toBe(STEP_TYPE_COLORS.logic)
  })

  it('returns generic color for generic step type', () => {
    expect(getStepTypeColor(FlowNodeType.GENERIC)).toBe(STEP_TYPE_COLORS.generic)
  })

  it('returns actionScript color for task with script type', () => {
    expect(
      getStepTypeColor(FlowNodeType.TASK, {
        type: ExecutorTypeEnum.SCRIPT_PYTHON,
        id: 'test',
        parameters: {},
      } as Parameters<typeof getStepTypeColor>[1])
    ).toBe(STEP_TYPE_COLORS.actionScript)
  })

  it('returns actionAap color for task with aap_job_template type', () => {
    expect(
      getStepTypeColor(FlowNodeType.TASK, {
        type: ExecutorTypeEnum.AAP_JOB_TEMPLATE,
        id: 'test',
        parameters: {},
      } as Parameters<typeof getStepTypeColor>[1])
    ).toBe(STEP_TYPE_COLORS.actionAap)
  })

  it('SECURITY: rejects internal-only aap type from metadata override, falls back to agentic color', () => {
    // 'aap' is internal-only — metadata.__executorType: 'aap' from untrusted workflow JSON
    // must be rejected to prevent forcing arbitrary nodes to render with AAP styling
    expect(
      getStepTypeColor(FlowNodeType.TASK, {
        type: ExecutorTypeEnum.AGENTIC,
        id: 'test',
        parameters: {},
        metadata: { __executorType: DetectedExecutorType.AAP },
      } as Parameters<typeof getStepTypeColor>[1])
    ).toBe(STEP_TYPE_COLORS.actionAgentic)
  })

  it('returns actionAgentic color for task with agentic type', () => {
    expect(
      getStepTypeColor(FlowNodeType.TASK, {
        type: ExecutorTypeEnum.AGENTIC,
        id: 'test',
        parameters: {},
      } as Parameters<typeof getStepTypeColor>[1])
    ).toBe(STEP_TYPE_COLORS.actionAgentic)
  })

  it('returns actionHttpRequest for task with http_request type', () => {
    expect(
      getStepTypeColor(FlowNodeType.TASK, {
        type: ExecutorTypeEnum.HTTP_REQUEST,
        id: 'test',
        parameters: {},
      } as Parameters<typeof getStepTypeColor>[1])
    ).toBe(STEP_TYPE_COLORS.actionHttpRequest)
  })

  it('returns actionDefault for task-reversed with no data', () => {
    expect(getStepTypeColor(FlowNodeType.TASK_REVERSED)).toBe(STEP_TYPE_COLORS.actionDefault)
  })

  it('returns actionDefault for unknown step type', () => {
    expect(getStepTypeColor('unknown')).toBe(STEP_TYPE_COLORS.actionDefault)
  })
})

describe('getAddStepPanelColor', () => {
  it('returns undefined for trigger and trigger subtypes', () => {
    expect(getAddStepPanelColor(RegistryStepId.TRIGGER)).toBeUndefined()
    expect(getAddStepPanelColor(RegistryStepId.TRIGGER_MANUAL)).toBeUndefined()
    expect(getAddStepPanelColor(RegistryStepId.TRIGGER_SCHEDULED)).toBeUndefined()
  })

  it('returns logic color for logic and logic subtypes', () => {
    expect(getAddStepPanelColor(RegistryStepId.LOGIC)).toBe(STEP_TYPE_COLORS.logic)
    expect(getAddStepPanelColor(RegistryStepId.LOGIC_CONDITION)).toBe(STEP_TYPE_COLORS.logic)
    expect(getAddStepPanelColor(RegistryStepId.LOGIC_CONVERGE)).toBe(STEP_TYPE_COLORS.logic)
    expect(getAddStepPanelColor(RegistryStepId.LOGIC_LOOP)).toBe(STEP_TYPE_COLORS.logic)
  })

  it('returns approval color for human tasks category and subtypes', () => {
    expect(getAddStepPanelColor(RegistryStepId.HUMAN_TASKS)).toBe(STEP_TYPE_COLORS.approval)
    expect(getAddStepPanelColor(RegistryStepId.APPROVAL)).toBe(STEP_TYPE_COLORS.approval)
    expect(getAddStepPanelColor(RegistryStepId.FORM_PROMPT)).toBe(STEP_TYPE_COLORS.approval)
  })

  it('returns actionScript color for action and action subtypes', () => {
    expect(getAddStepPanelColor(RegistryStepId.ACTION)).toBe(STEP_TYPE_COLORS.actionScript)
    expect(getAddStepPanelColor(RegistryStepId.ACTION_SCRIPT_PYTHON)).toBe(STEP_TYPE_COLORS.actionScript)
    expect(getAddStepPanelColor(RegistryStepId.ACTION_API)).toBe(STEP_TYPE_COLORS.actionScript)
    expect(getAddStepPanelColor(RegistryStepId.ACTION_KAFKA)).toBe(STEP_TYPE_COLORS.actionScript)
  })

  it('returns actionAgentic color for agent', () => {
    expect(getAddStepPanelColor(RegistryStepId.AGENT)).toBe(STEP_TYPE_COLORS.actionAgentic)
  })

  it('returns actionAap color for AAP execution category', () => {
    expect(getAddStepPanelColor(RegistryStepId.AAP_EXECUTION)).toBe(STEP_TYPE_COLORS.actionAap)
  })

  it('returns undefined for empty or unknown registry id', () => {
    expect(getAddStepPanelColor('')).toBeUndefined()
    expect(getAddStepPanelColor('unknown')).toBeUndefined()
  })
})

describe('STEP_TYPE_COLORS light-mode accents', () => {
  it('uses light-dark() with UX light tokens and preserves dark pastel tokens', () => {
    for (const key of Object.keys(STEP_TYPE_COLORS) as StepTypeColorKey[]) {
      const value = STEP_TYPE_COLORS[key]
      expect(value).toMatch(/^light-dark\(/)
      expect(lightModeNonstatusVarName(value)).toMatch(/^--pf-t--global--color--nonstatus--/)
      expect(value).toContain('nonstatus--')
    }
  })

  it('maps add-step panel colors to the same accents as canvas steps', () => {
    expect(getAddStepPanelColor(RegistryStepId.LOGIC_CONDITION)).toBe(STEP_TYPE_COLORS.logic)
    expect(getAddStepPanelColor(RegistryStepId.ACTION_API)).toBe(STEP_TYPE_COLORS.actionScript)
    expect(getAddStepPanelColor(RegistryStepId.AGENT)).toBe(STEP_TYPE_COLORS.actionAgentic)
    expect(getAddStepPanelColor(RegistryStepId.AAP_EXECUTION)).toBe(STEP_TYPE_COLORS.actionAap)
  })

  it('meets at least 3:1 contrast on the floating step surface for every resolved light-mode accent', () => {
    for (const key of Object.keys(STEP_TYPE_COLORS) as StepTypeColorKey[]) {
      const varName = lightModeNonstatusVarName(STEP_TYPE_COLORS[key])
      const accent = resolvePatternFlyVarToHex(varName, patternFlyLightVariables)
      const ratio = contrastRatio(accent, lightStepSurfaceHex)
      expect(
        ratio,
        `${key} (${varName} -> ${accent}) vs ${PF_LIGHT_STEP_SURFACE_VAR} (${lightStepSurfaceHex})`
      ).toBeGreaterThanOrEqual(MIN_NON_TEXT_ACCENT_CONTRAST)
    }
  })
})
