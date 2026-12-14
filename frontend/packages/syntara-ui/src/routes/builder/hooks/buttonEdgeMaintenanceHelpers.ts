import { EdgeHandleEnum } from '@syntara/contracts'

import { FlowNodeType } from '../../../constants/nodeTypes'
import type { ButtonEdgePlaceholderNode, NodeType } from '../../workflows/canvas/nodes/NodeType'
import { isSwitchCasePort } from '../utils/switchCaseHelpers'

export type HandlePositionConfig = {
  yOffset: number
}

/**
 * Placeholder x offset used until React Flow has measured the source node. Historically this
 * was the only value, which placed placeholders inside nodes wider than 200px.
 */
const UNGAUGED_PLACEHOLDER_X_OFFSET = 200

/**
 * Vertical offsets of the branch handles that button edges hang from, per node type.
 * Shared with the layout engine so a relayout can re-anchor placeholder nodes to their
 * source node's new position with the same offsets.
 */
export const MULTI_HANDLE_Y_OFFSETS: Record<string, Record<string, number>> = {
  [FlowNodeType.CONDITION]: {
    [EdgeHandleEnum.TRUE]: -30,
    [EdgeHandleEnum.FALSE]: 30,
  },
  [FlowNodeType.APPROVAL]: {
    [EdgeHandleEnum.APPROVED]: -30,
    [EdgeHandleEnum.REJECTED]: 30,
  },
  [FlowNodeType.LOOP]: {
    [EdgeHandleEnum.DONE]: -30,
    [EdgeHandleEnum.LOOP]: 30,
  },
}

/**
 * Where a button-edge placeholder sits, relative to its source node: just past the node's
 * right edge (React Flow's measured width), at the branch handle's height. Falls back to
 * the historical 200px while the node is unmeasured. Keeping the placeholder outside the
 * node matters because its React Flow wrapper is a pointer-events target: an approval node
 * is ~300px wide, and a placeholder placed at +200px covered the node's own header Edit
 * control, blocking clicks on it.
 *
 * Returns null for a handle that is not a known branch handle (switch case ports), whose
 * offsets are computed per node elsewhere.
 */
export function buttonEdgePlaceholderPosition(node: NodeType, handleId?: string): { x: number; y: number } | null {
  const xOffset = node.measured?.width ?? UNGAUGED_PLACEHOLDER_X_OFFSET
  if (handleId === undefined) {
    return { x: node.position.x + xOffset, y: node.position.y }
  }
  const yOffset = node.type ? MULTI_HANDLE_Y_OFFSETS[node.type]?.[handleId] : undefined
  if (yOffset === undefined) {
    return null
  }
  return { x: node.position.x + xOffset, y: node.position.y + yOffset }
}

/**
 * The real node a button-edge placeholder belongs to: its id is `placeholder-<nodeId>` or
 * `placeholder-<nodeId>-<branchHandle>`. Node ids may themselves contain dashes, so match
 * by exact prefix against the real nodes rather than parsing the id.
 */
export function placeholderSourceNode(placeholder: NodeType, realNodes: NodeType[]): NodeType | undefined {
  if (!placeholder.id.startsWith('placeholder-')) {
    return undefined
  }
  return realNodes.find(
    (n) => placeholder.id === `placeholder-${n.id}` || placeholder.id.startsWith(`placeholder-${n.id}-`)
  )
}

/** The branch handle a `placeholder-<nodeId>-<handle>` id carries, if any. */
export function placeholderHandleId(placeholderId: string, sourceNodeId: string): string | undefined {
  const rest = placeholderId.slice(`placeholder-${sourceNodeId}`.length)
  return rest.startsWith('-') ? rest.slice(1) : undefined
}

export function createButtonEdgePlaceholderNode(params: {
  id: string
  position: { x: number; y: number }
}): ButtonEdgePlaceholderNode {
  return {
    id: params.id,
    type: FlowNodeType.PLACEHOLDER,
    position: params.position,
    data: {},
    draggable: false,
    selectable: false,
    // React Flow adds pointer events to the wrapper when the canvas handles node clicks.
    style: { pointerEvents: 'none' },
  }
}

export type ProcessMultiHandleNodeOptions = {
  node: NodeType
  handles: readonly string[]
  handlePositions: Record<string, HandlePositionConfig>
  connectedHandles: Map<string, Set<string>>
  pendingEdge: { sourceNodeId: string; sourceHandle?: string } | null
  nodes: NodeType[]
  handlesNeedingButtonEdges: { nodeId: string; handleId: string }[]
  placeholderNodesToAdd: ButtonEdgePlaceholderNode[]
}

export function processMultiHandleNode(options: ProcessMultiHandleNodeOptions) {
  const {
    node,
    handles,
    handlePositions,
    connectedHandles,
    pendingEdge,
    nodes,
    handlesNeedingButtonEdges,
    placeholderNodesToAdd,
  } = options
  handles.forEach((handleId) => {
    const handleConnected = connectedHandles.get(node.id)?.has(handleId) ?? false
    const hasPendingEdge = pendingEdge?.sourceNodeId === node.id && pendingEdge?.sourceHandle === handleId

    if (!handleConnected && !hasPendingEdge) {
      handlesNeedingButtonEdges.push({ nodeId: node.id, handleId })

      const placeholderId = `placeholder-${node.id}-${handleId}`
      const placeholderExists = nodes.some((n) => n.id === placeholderId)

      if (!placeholderExists) {
        const position = buttonEdgePlaceholderPosition(node, handleId) ??
          // A switch case port has no static offset; fall back to its dynamic handle position.
          {
            x: node.position.x + (node.measured?.width ?? 200),
            y: node.position.y + (handlePositions[handleId]?.yOffset ?? 0),
          }
        placeholderNodesToAdd.push(
          createButtonEdgePlaceholderNode({
            id: placeholderId,
            position,
          })
        )
      }
    }
  })
}

export function mergeNewPlaceholderNodes(
  placeholders: ButtonEdgePlaceholderNode[],
  currentNodes: NodeType[]
): NodeType[] {
  const existingIds = new Set(currentNodes.map((n) => n.id))
  const nodesToAdd = placeholders.filter((n) => !existingIds.has(n.id))
  return nodesToAdd.length > 0 ? [...currentNodes, ...nodesToAdd] : currentNodes
}

export type ButtonEdgeFilterContext = {
  conditionHandles: { nodeId: string; handleId: string }[]
  loopHandles: { nodeId: string; handleId: string }[]
  approvalHandles: { nodeId: string; handleId: string }[]
  switchHandles: { nodeId: string; handleId: string }[]
  regularNodeIds: string[]
  activeNodeId: string | null
  activeHandle: string | null
}

function isSwitchHandleId(handleId: string | null | undefined): boolean {
  return handleId === EdgeHandleEnum.DEFAULT || isSwitchCasePort(handleId)
}

function keepIfNeeded<T extends { source: string; sourceHandle?: string | null; data?: Record<string, unknown> }>(
  edge: T,
  handles: { nodeId: string; handleId: string }[],
  ctx: ButtonEdgeFilterContext
): (T & { data: Record<string, unknown> }) | null {
  const isNeeded = handles.some((h) => h.nodeId === edge.source && h.handleId === edge.sourceHandle)
  if (!isNeeded) return null
  return {
    ...edge,
    data: {
      ...edge.data,
      isActive: ctx.activeNodeId === edge.source && ctx.activeHandle === edge.sourceHandle,
    },
  }
}

const HANDLE_TO_CONTEXT_KEY: Record<
  string,
  keyof Pick<ButtonEdgeFilterContext, 'conditionHandles' | 'loopHandles' | 'approvalHandles'>
> = {
  [EdgeHandleEnum.TRUE]: 'conditionHandles',
  [EdgeHandleEnum.FALSE]: 'conditionHandles',
  [EdgeHandleEnum.DONE]: 'loopHandles',
  [EdgeHandleEnum.LOOP]: 'loopHandles',
  [EdgeHandleEnum.APPROVED]: 'approvalHandles',
  [EdgeHandleEnum.REJECTED]: 'approvalHandles',
}

export function getKeptButtonEdge<
  T extends { source: string; sourceHandle?: string | null; data?: Record<string, unknown> },
>(edge: T, ctx: ButtonEdgeFilterContext): (T & { data: Record<string, unknown> }) | null {
  const handleId = edge.sourceHandle

  const ctxKey = handleId ? HANDLE_TO_CONTEXT_KEY[handleId] : undefined
  if (ctxKey) {
    return keepIfNeeded(edge, ctx[ctxKey], ctx)
  }

  if (isSwitchHandleId(handleId)) {
    return keepIfNeeded(edge, ctx.switchHandles, ctx)
  }

  if ((handleId === EdgeHandleEnum.SOURCE || !handleId) && ctx.regularNodeIds.includes(edge.source)) {
    return {
      ...edge,
      data: {
        ...edge.data,
        isActive: ctx.activeNodeId === edge.source && (ctx.activeHandle === EdgeHandleEnum.SOURCE || !ctx.activeHandle),
      },
    }
  }

  return null
}
