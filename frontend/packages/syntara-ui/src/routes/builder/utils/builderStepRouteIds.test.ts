import { describe, expect, it, vi } from 'vitest'

import { focusWorkflowCanvasStep, resolveFlowNodeIdForStableStep, resolveStableStepId } from './builderStepRouteIds'

describe('builderStepRouteIds', () => {
  it('maps trigger display ids to stable trigger ids', () => {
    const triggers = [{ id: 'snow_trigger' }, { id: 'manual_trigger' }]
    expect(resolveStableStepId('trigger-1', triggers)).toBe('manual_trigger')
  })

  it('keeps activity ids unchanged', () => {
    expect(resolveStableStepId('run_backup', [])).toBe('run_backup')
  })

  it('resolves stable trigger ids back to display ids for canvas lookup', () => {
    const triggers = [{ id: 'snow_trigger' }]
    expect(resolveFlowNodeIdForStableStep('snow_trigger', triggers)).toBe('trigger-0')
  })

  it('returns focus to the canvas step Edit control when closing the panel', () => {
    const node = document.createElement('div')
    node.className = 'react-flow__node'
    node.dataset.id = 'check_temperature'
    const edit = document.createElement('button')
    edit.type = 'button'
    edit.setAttribute('aria-label', 'Edit Check Temperature')
    node.append(edit)
    document.body.append(node)

    const focusSpy = vi.spyOn(edit, 'focus')
    focusWorkflowCanvasStep('check_temperature')
    expect(focusSpy).toHaveBeenCalled()
    node.remove()
  })

  it('returns focus to the canvas step View control when closing the panel in version view', () => {
    const node = document.createElement('div')
    node.className = 'react-flow__node'
    node.dataset.id = 'python_step'
    const view = document.createElement('button')
    view.type = 'button'
    view.setAttribute('aria-label', 'View Python Script')
    node.append(view)
    document.body.append(node)

    const focusSpy = vi.spyOn(view, 'focus')
    focusWorkflowCanvasStep('python_step')
    expect(focusSpy).toHaveBeenCalled()
    node.remove()
  })
})
