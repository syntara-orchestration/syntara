import { describe, expect, it } from 'vitest'

import { FlowNodeType } from '../../../constants/nodeTypes'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'

import { nodesHaveCompleteStoredPositions } from './storedLayoutCoverage'

function taskNode(id: string): NodeType {
  return {
    id,
    type: FlowNodeType.TASK,
    position: { x: 0, y: 0 },
    data: { id, name: id },
  } as NodeType
}

function triggerNode(index: number): NodeType {
  return {
    id: `trigger-${index}`,
    type: FlowNodeType.TRIGGER,
    position: { x: 0, y: 0 },
    data: { name: 'Trigger' },
  } as NodeType
}

describe('nodesHaveCompleteStoredPositions', () => {
  it('returns false when nodePositions is empty', () => {
    expect(nodesHaveCompleteStoredPositions([taskNode('a')], {}, [])).toBe(false)
  })

  it('returns false when only placeholder nodes are on the canvas', () => {
    const nodes = [
      {
        id: 'placeholder-a',
        type: FlowNodeType.PLACEHOLDER,
        position: { x: 0, y: 0 },
        data: {},
      } as NodeType,
    ]
    expect(nodesHaveCompleteStoredPositions(nodes, { a: { x: 1, y: 2 } }, [])).toBe(false)
  })

  it('returns false when any real node lacks a stored position', () => {
    const nodes = [taskNode('a'), taskNode('b')]
    expect(nodesHaveCompleteStoredPositions(nodes, { a: { x: 0, y: 0 } }, [])).toBe(false)
  })

  it('returns true when every real node has a stored position', () => {
    const nodes = [taskNode('a'), taskNode('b')]
    expect(nodesHaveCompleteStoredPositions(nodes, { a: { x: 0, y: 0 }, b: { x: 10, y: 10 } }, [])).toBe(true)
  })

  it('ignores placeholder nodes when checking coverage', () => {
    const nodes = [
      taskNode('a'),
      {
        id: 'placeholder-a',
        type: FlowNodeType.PLACEHOLDER,
        position: { x: 0, y: 0 },
        data: {},
      } as NodeType,
    ]
    expect(nodesHaveCompleteStoredPositions(nodes, { a: { x: 1, y: 2 } }, [])).toBe(true)
  })

  it('resolves trigger display ids to definition ids in nodePositions', () => {
    const triggers = [{ id: 'manual_trigger_0' }, { id: 'webhook_trigger_1' }]
    const nodes = [triggerNode(0), triggerNode(1), taskNode('task-1')]
    const positions = {
      manual_trigger_0: { x: 1, y: 2 },
      webhook_trigger_1: { x: 3, y: 4 },
      'task-1': { x: 5, y: 6 },
    }
    expect(nodesHaveCompleteStoredPositions(nodes, positions, triggers)).toBe(true)
  })

  it('returns false when triggers are empty but positions use definition ids', () => {
    const nodes = [triggerNode(0), taskNode('task-1')]
    const positions = {
      manual_trigger_0: { x: 1, y: 2 },
      'task-1': { x: 5, y: 6 },
    }
    expect(nodesHaveCompleteStoredPositions(nodes, positions, [])).toBe(false)
  })
})
