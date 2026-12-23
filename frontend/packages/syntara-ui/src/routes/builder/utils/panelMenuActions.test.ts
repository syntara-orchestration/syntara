import type { Node } from '@xyflow/react'
import { describe, expect, it, vi } from 'vitest'

import type { NodeType } from '../../workflows/canvas/nodes/NodeType'

import { buildPanelMenuActions } from './panelMenuActions'

describe('buildPanelMenuActions', () => {
  it('returns only reset view in add mode when provided', () => {
    const resetView = vi.fn()
    const actions = buildPanelMenuActions('add', undefined, [], {
      onClose: vi.fn(),
      resetViewAction: { id: 'reset-view', label: 'Reset view', onClick: resetView },
    })
    expect(actions).toHaveLength(1)
    expect(actions[0].id).toBe('reset-view')
  })

  it('returns empty actions in add mode without reset view', () => {
    const actions = buildPanelMenuActions('add', undefined, [], { onClose: vi.fn() })
    expect(actions).toEqual([])
  })

  it('filters out the view-details action', () => {
    const node: Node<NodeType['data']> = {
      id: 'task-1',
      type: 'task',
      position: { x: 0, y: 0 },
      data: { id: 'task-1', type: 'task', name: 'Task' },
    }

    const actions = buildPanelMenuActions(
      'edit',
      node,
      [
        { id: 'view-details', label: 'View step details', onClick: vi.fn() },
        { id: 'delete', label: 'Delete', onClick: vi.fn(), variant: 'danger' },
      ],
      { onClose: vi.fn() }
    )

    expect(actions.find((a) => a.id === 'view-details')).toBeUndefined()
    expect(actions.find((a) => a.id === 'delete')).toBeDefined()
  })

  it('prepends reset view action when provided', () => {
    const node: Node<NodeType['data']> = {
      id: 'task-1',
      type: 'task',
      position: { x: 0, y: 0 },
      data: { id: 'task-1', type: 'task', name: 'Task' },
    }

    const resetView = vi.fn()
    const actions = buildPanelMenuActions('edit', node, [{ id: 'duplicate', label: 'Duplicate', onClick: vi.fn() }], {
      onClose: vi.fn(),
      resetViewAction: { id: 'reset-view', label: 'Reset view', onClick: resetView },
    })

    expect(actions[0].id).toBe('reset-view')
    expect(actions[0].separator).toBeUndefined()
    expect(actions[1].separator).toBe(true)
    actions[0].onClick()
    expect(resetView).toHaveBeenCalledTimes(1)
  })

  it('returns only reset view in read-only edit mode', () => {
    const onClose = vi.fn()
    const resetView = vi.fn()
    const node: Node<NodeType['data']> = {
      id: 'task-1',
      type: 'task',
      position: { x: 0, y: 0 },
      data: { id: 'task-1', type: 'task', name: 'Task' },
    }

    const actions = buildPanelMenuActions(
      'edit',
      node,
      [
        { id: 'duplicate', label: 'Duplicate', onClick: vi.fn() },
        { id: 'delete', label: 'Delete', onClick: vi.fn(), variant: 'danger' },
      ],
      {
        onClose,
        readOnly: true,
        resetViewAction: { id: 'reset-view', label: 'Reset view', onClick: resetView },
      }
    )

    expect(actions).toHaveLength(1)
    expect(actions[0].id).toBe('reset-view')
  })

  it('returns empty actions in read-only edit mode without reset view', () => {
    const node: Node<NodeType['data']> = {
      id: 'task-1',
      type: 'task',
      position: { x: 0, y: 0 },
      data: { id: 'task-1', type: 'task', name: 'Task' },
    }

    const actions = buildPanelMenuActions('edit', node, [{ id: 'delete', label: 'Delete', onClick: vi.fn() }], {
      onClose: vi.fn(),
      readOnly: true,
    })

    expect(actions).toEqual([])
  })

  it('wraps delete action to close panel', () => {
    const onClose = vi.fn()
    const onDelete = vi.fn()
    const node: Node<NodeType['data']> = {
      id: 'task-1',
      type: 'task',
      position: { x: 0, y: 0 },
      data: { id: 'task-1', type: 'task', name: 'Task' },
    }

    const actions = buildPanelMenuActions(
      'edit',
      node,
      [
        {
          id: 'delete',
          label: 'Delete',
          onClick: onDelete,
          variant: 'danger',
        },
      ],
      { onClose }
    )

    expect(actions).toHaveLength(1)
    actions[0].onClick()
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
