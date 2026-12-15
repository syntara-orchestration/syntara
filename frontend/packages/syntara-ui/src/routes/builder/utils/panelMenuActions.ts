import type { Node } from '@xyflow/react'

import type { StepMenuAction, useStepMenuActions } from '../../workflows/canvas/nodes/hooks/useStepMenuActions'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'

type MenuActions = ReturnType<typeof useStepMenuActions>

type BuildPanelMenuActionsOptions = {
  onClose: () => void
  resetViewAction?: StepMenuAction
}

export function buildPanelMenuActions(
  mode: 'add' | 'edit',
  node: Node<NodeType['data']> | undefined,
  menuActions: MenuActions,
  { onClose, resetViewAction }: BuildPanelMenuActionsOptions
) {
  if (mode === 'add') {
    return resetViewAction ? [resetViewAction] : []
  }

  if (!node) return []

  const actions = menuActions
    .filter((action) => action.id !== 'view-details')
    .map((action) => {
      if (action.separator || action.id !== 'delete') {
        return action
      }
      return {
        ...action,
        onClick: () => {
          action.onClick()
          onClose()
        },
      }
    })

  if (!resetViewAction) {
    return actions
  }

  return [resetViewAction, { id: 'sep-reset-view', label: '', onClick: () => undefined, separator: true }, ...actions]
}
