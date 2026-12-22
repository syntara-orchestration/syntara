import { toPositionKey, toReactFlowNodeId } from '../../../utils/triggerNodeIds'

/** Stable workflow-store step id for URLs (trigger ids, not `trigger-0` display ids). */
export function resolveStableStepId(flowNodeId: string, triggers: Array<{ id: string }>): string {
  return toPositionKey(flowNodeId, triggers)
}

export function resolveFlowNodeIdForStableStep(stableStepId: string, triggers: Array<{ id: string }>): string {
  return toReactFlowNodeId(stableStepId, triggers)
}

/** Return focus to the canvas step tile when the parameters panel closes. */
export function focusWorkflowCanvasStep(flowNodeId: string): void {
  const selector = `.react-flow__node[data-id="${CSS.escape(flowNodeId)}"]`
  const nodeEl = document.querySelector(selector)
  if (!(nodeEl instanceof HTMLElement)) {
    return
  }

  const openStepButton =
    nodeEl.querySelector<HTMLButtonElement>('button[aria-label^="Edit "]') ??
    nodeEl.querySelector<HTMLButtonElement>('button[aria-label^="View "]')
  if (openStepButton) {
    openStepButton.focus()
    return
  }

  const focusTarget =
    nodeEl.querySelector<HTMLElement>('[data-syn-step-root] [tabindex="0"]') ??
    nodeEl.querySelector<HTMLElement>('button[type="button"]') ??
    nodeEl

  focusTarget.focus()
}
