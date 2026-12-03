import { ActivityTypeEnum, ExecutorTypeEnum, type TaskActivity } from '@syntara/contracts'

import { FlowNodeType } from '../../../constants/nodeTypes'
import { AAP_STEP_IDS, RegistryStepId } from '../../../constants/registryStepIds'

import { detectTaskExecutorType, DetectedExecutorType } from './nodes/common/detectTaskExecutorType'

const pfNonstatus = (shade: string) => `var(--pf-t--global--color--nonstatus--${shade})`

/**
 * UX light-mode accents use darker non-status tokens for WCAG 3:1 on white canvas/step surfaces;
 * dark mode keeps the prior pastel tokens via `light-dark()`.
 */
function stepTypeAccent(lightShade: string, darkShade: string): string {
  return `light-dark(${pfNonstatus(lightShade)}, ${pfNonstatus(darkShade)})`
}

/**
 * PatternFly theme tokens for workflow step type indicators on the canvas (UX-aligned).
 * Used for the colored bar and icon on each step.
 */
export const STEP_TYPE_COLORS = {
  trigger: stepTypeAccent('gray--500', 'gray--300'),
  logic: stepTypeAccent('orangered--400', 'orangered--200'),
  approval: stepTypeAccent('teal--400', 'teal--100'),
  actionScript: stepTypeAccent('purple--400', 'purple--200'),
  actionHttpRequest: stepTypeAccent('purple--400', 'purple--200'),
  actionAap: stepTypeAccent('gray--400', 'gray--100'),
  actionAgentic: stepTypeAccent('blue--400', 'blue--200'),
  actionDefault: stepTypeAccent('purple--400', 'purple--200'),
  generic: stepTypeAccent('gray--500', 'gray--300'),
} as const

export type StepTypeColorKey = keyof typeof STEP_TYPE_COLORS

/**
 * Resolved light-mode accent hex values (PatternFly non-status tokens). Used for contrast regression tests.
 */
export const STEP_TYPE_LIGHT_MODE_ACCENTS = {
  trigger: '#383838',
  logic: '#b1380b',
  approval: '#004d4d',
  actionScript: '#5e40be',
  actionHttpRequest: '#5e40be',
  actionAap: '#4d4d4d',
  actionAgentic: '#004d99',
  actionDefault: '#5e40be',
  generic: '#383838',
} as const satisfies Record<StepTypeColorKey, string>

/**
 * Returns the color token for the colored bar at the top of a workflow step.
 * In v2, task step type maps to its executor (e.g. 'script', 'http_request', 'agentic', 'aap_job_template', 'approval').
 */
export function getStepTypeColor(nodeType: string, data?: { type?: string }): string {
  if (nodeType === FlowNodeType.TRIGGER) {
    return STEP_TYPE_COLORS.trigger
  }
  if (nodeType === ActivityTypeEnum.APPROVAL) {
    return STEP_TYPE_COLORS.approval
  }
  if (
    nodeType === ActivityTypeEnum.CONDITION ||
    nodeType === ActivityTypeEnum.LOOP ||
    nodeType === ActivityTypeEnum.CONVERGE ||
    nodeType === ActivityTypeEnum.SWITCH ||
    nodeType === ActivityTypeEnum.WAIT
  ) {
    return STEP_TYPE_COLORS.logic
  }
  if (nodeType === FlowNodeType.GENERIC) {
    return STEP_TYPE_COLORS.generic
  }
  if (nodeType === FlowNodeType.TASK || nodeType === FlowNodeType.TASK_REVERSED) {
    return getTaskStepColor(data as TaskActivity | undefined)
  }
  return STEP_TYPE_COLORS.actionDefault
}

function getTaskStepColor(data: TaskActivity | undefined): string {
  if (!data?.type) {
    return STEP_TYPE_COLORS.actionDefault
  }
  const { actualExecutor } = detectTaskExecutorType(data)
  if (actualExecutor === ExecutorTypeEnum.SCRIPT) {
    return STEP_TYPE_COLORS.actionScript
  }
  if (actualExecutor === ExecutorTypeEnum.HTTP_REQUEST) {
    return STEP_TYPE_COLORS.actionHttpRequest
  }
  if (
    actualExecutor === ExecutorTypeEnum.AAP_JOB_TEMPLATE ||
    actualExecutor === ExecutorTypeEnum.AAP_WORKFLOW_JOB_TEMPLATE ||
    actualExecutor === DetectedExecutorType.AAP
  ) {
    return STEP_TYPE_COLORS.actionAap
  }
  if (actualExecutor === ExecutorTypeEnum.AGENTIC) {
    return STEP_TYPE_COLORS.actionAgentic
  }
  return STEP_TYPE_COLORS.actionDefault
}

const ADD_PANEL_TRIGGER_IDS: ReadonlySet<string> = new Set([
  RegistryStepId.TRIGGER,
  RegistryStepId.TRIGGER_MANUAL,
  RegistryStepId.TRIGGER_SCHEDULED,
  RegistryStepId.TRIGGER_WEBHOOK,
  RegistryStepId.TRIGGER_EDA,
])

const ADD_PANEL_LOGIC_IDS: ReadonlySet<string> = new Set([
  RegistryStepId.LOGIC,
  RegistryStepId.LOGIC_CONDITION,
  RegistryStepId.LOGIC_CONVERGE,
  RegistryStepId.LOGIC_LOOP,
  RegistryStepId.LOGIC_SWITCH,
  RegistryStepId.LOGIC_WAIT,
])

const ADD_PANEL_ACTION_IDS: ReadonlySet<string> = new Set([
  RegistryStepId.ACTION,
  RegistryStepId.ACTION_SCRIPT,
  RegistryStepId.ACTION_API,
])

/**
 * Returns the accent color for a card in the Add step panel (registry step type or subtype id).
 * Trigger has no accent; AAP uses gray; other types match canvas node colors.
 */
export function getAddStepPanelColor(registryStepId: string): string | undefined {
  if (!registryStepId) return undefined
  if (ADD_PANEL_TRIGGER_IDS.has(registryStepId)) return undefined
  if (ADD_PANEL_LOGIC_IDS.has(registryStepId)) return STEP_TYPE_COLORS.logic
  if (registryStepId === RegistryStepId.APPROVAL) return STEP_TYPE_COLORS.approval
  if (ADD_PANEL_ACTION_IDS.has(registryStepId)) return STEP_TYPE_COLORS.actionScript
  if (registryStepId === RegistryStepId.AGENT) return STEP_TYPE_COLORS.actionAgentic
  if (AAP_STEP_IDS.has(registryStepId as (typeof RegistryStepId)[keyof typeof RegistryStepId])) {
    return STEP_TYPE_COLORS.actionAap
  }
  return undefined
}
