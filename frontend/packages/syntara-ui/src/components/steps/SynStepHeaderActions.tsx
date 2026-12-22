import { Flex, FlexItem } from '@patternfly/react-core'
import type { ComponentProps } from 'react'

import type { StepMenuAction } from '../../routes/workflows/canvas/nodes/hooks/useStepMenuActions'

import { SynStepEditButton } from './SynStepEditButton'
import { SynStepExpandToggle } from './SynStepExpandToggle'
import actionsStyles from './SynStepHeaderActions.module.css'
import { SynStepMenu } from './SynStepMenu'

export function SynStepHeaderActions(
  props: Readonly<{
    stepTitle: string
    menuActions?: StepMenuAction[]
    expandable?: boolean
    showViewButton: boolean
    showKebabMenu: boolean
    viewButtonMode?: 'edit' | 'view'
    menuClassName?: string
    menuPopperProps?: ComponentProps<typeof SynStepMenu>['popperProps']
  }>
) {
  const menuActions = props.menuActions ?? []
  const openStepAction = menuActions.find((action) => action.id === 'view-details')
  const showOpenStepButton = props.showViewButton && openStepAction !== undefined
  const kebabActions = openStepAction ? menuActions.filter((action) => action.id !== 'view-details') : menuActions
  const showMenu = props.showKebabMenu && kebabActions.length > 0
  const showExpand = props.expandable === true

  if (!showOpenStepButton && !showExpand && !showMenu) {
    return null
  }

  return (
    <Flex
      alignItems={{ default: 'alignItemsCenter' }}
      className={`nodrag nopan ${actionsStyles.actionsRow}`}
      data-syn-step-actions=""
    >
      {showExpand ? (
        <FlexItem>
          <SynStepExpandToggle stepLabel={props.stepTitle} />
        </FlexItem>
      ) : null}
      {showOpenStepButton && openStepAction ? (
        <FlexItem>
          <SynStepEditButton
            stepTitle={props.stepTitle}
            onClick={openStepAction.onClick}
            mode={props.viewButtonMode ?? 'edit'}
          />
        </FlexItem>
      ) : null}
      {showMenu ? (
        <FlexItem>
          <SynStepMenu menuActions={kebabActions} className={props.menuClassName} popperProps={props.menuPopperProps} />
        </FlexItem>
      ) : null}
    </Flex>
  )
}
