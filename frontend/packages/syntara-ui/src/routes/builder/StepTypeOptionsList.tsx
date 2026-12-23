import {
  Content,
  ContentVariants,
  Flex,
  FlexItem,
  Split,
  SplitItem,
  Stack,
  StackItem,
  Title,
  Tooltip,
} from '@patternfly/react-core'
import { RhUiLockIcon } from '@patternfly/react-icons'
import type { CSSProperties, KeyboardEvent, ReactElement } from 'react'

import { SynPanel } from '../../components/layout/SynPanel'
import { AAP_STEP_IDS } from '../../constants/registryStepIds'
import { renderStepIcon } from '../workflows/canvas/nodes/renderStepIcon'
import { getAddStepPanelColor } from '../workflows/canvas/stepTypeColors'

import type { StepSubtypeDefinition, StepTypeDefinition } from './registry/StepRegistry'
import styles from './StepTypeOptionsList.module.css'
import { resolveIconForType } from './utils/stepIcons'

export type StepTypeOption = Pick<
  StepTypeDefinition | StepSubtypeDefinition,
  'id' | 'label' | 'icon' | 'description'
> & {
  /** Entry is listed but cannot be added (for example a revealed restricted step type); shown padlocked. */
  isDisabled?: boolean
  /** A fully restricted category stays openable and displays a lock. */
  isRestrictedCategory?: boolean
  /** Explains the restriction on hover and focus. */
  restrictionTooltip?: string
  /** Hierarchy path shown for nested search results, e.g. `Action › Python Script`. */
  breadcrumb?: string
}

type StepTypeOptionsListProps = {
  stepTypes: StepTypeOption[]
  onSelect: (stepTypeId: string) => void
  /** Optional id of a visible group heading to associate via aria-describedby. */
  describedById?: string
}

export function StepTypeOptionsList(props: StepTypeOptionsListProps) {
  return props.stepTypes.map((stepType) => (
    <StackItem key={stepType.id}>
      <StepTypeOptionCard stepType={stepType} onSelect={props.onSelect} describedById={props.describedById} />
    </StackItem>
  ))
}

function isAapStepType(stepTypeId: string): boolean {
  for (const aapId of AAP_STEP_IDS) {
    if (aapId === stepTypeId) return true
  }
  return false
}

function stepTypeListIconColor(stepTypeId: string, accentColor: string | undefined): string | undefined {
  // AAP steps use gray icons (no color tint).
  if (isAapStepType(stepTypeId)) return undefined
  return accentColor
}

function stepTypeOptionStyle(isDisabled: boolean, accentColor: string | undefined): CSSProperties {
  return {
    cursor: isDisabled ? 'not-allowed' : 'pointer',
    ...(isDisabled ? { opacity: 0.5 } : {}),
    ...(accentColor ? ({ '--step-type-accent': accentColor } as CSSProperties) : {}),
  }
}

function stepTypeDescribedBy(stepType: StepTypeOption, describedById?: string) {
  const secondaryText = stepType.breadcrumb ?? stepType.description
  const secondaryId = secondaryText ? `step-type-secondary-${stepType.id}` : undefined
  const describedBy = [secondaryId, describedById].filter(Boolean).join(' ') || undefined
  return { secondaryText, secondaryId, describedBy }
}

function stepTypeOptionKeyDown(isDisabled: boolean, onSelect: () => void) {
  return (event: KeyboardEvent) => {
    if (isDisabled) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onSelect()
    }
  }
}

function StepTypeOptionSecondary(props: {
  secondaryText: string | undefined
  secondaryId: string | undefined
  breadcrumb?: string
}) {
  if (!props.secondaryText) return null
  return (
    <StackItem>
      <Content
        id={props.secondaryId}
        data-testid={props.breadcrumb ? 'step-type-breadcrumb' : 'step-type-description'}
        component={ContentVariants.small}
        className={props.breadcrumb ? styles.breadcrumb : undefined}
      >
        {props.secondaryText}
      </Content>
    </StackItem>
  )
}

function StepTypeOptionHeading(props: { label: string; showLock: boolean }) {
  return (
    <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }} flexWrap={{ default: 'nowrap' }}>
      <FlexItem flex={{ default: props.showLock ? 'flex_1' : 'flexNone' }} style={{ minWidth: 0 }}>
        <Title headingLevel="h3" size="md">
          {props.label}
        </Title>
      </FlexItem>
      {props.showLock && (
        <FlexItem
          flex={{ default: 'flexNone' }}
          aria-hidden="true"
          data-testid="step-type-lock-icon"
          style={{ color: 'var(--pf-t--global--icon--color--disabled)' }}
        >
          <RhUiLockIcon />
        </FlexItem>
      )}
    </Flex>
  )
}

function withRestrictionTooltip(tooltip: string | undefined, card: ReactElement) {
  if (!tooltip) return card
  return (
    <Tooltip content={tooltip} position="left">
      {card}
    </Tooltip>
  )
}

type StepTypeOptionCardProps = {
  stepType: StepTypeOption
  onSelect: (stepTypeId: string) => void
  describedById?: string
}

function StepTypeOptionCard({ stepType, onSelect, describedById }: StepTypeOptionCardProps) {
  const isDisabled = stepType.isDisabled === true
  const showLock = isDisabled || stepType.isRestrictedCategory === true
  const { icon, id } = resolveIconForType({ stepTypeId: stepType.id })
  const accentColor = getAddStepPanelColor(stepType.id)
  const { secondaryText, secondaryId, describedBy } = stepTypeDescribedBy(stepType, describedById)
  const selectStep = () => onSelect(stepType.id)

  const card = (
    <SynPanel
      variant="bordered"
      isGlass={false}
      isScrollable={false}
      onClick={isDisabled ? undefined : selectStep}
      onKeyDown={stepTypeOptionKeyDown(isDisabled, selectStep)}
      className={accentColor ? styles.stepTypeOption : undefined}
      style={stepTypeOptionStyle(isDisabled, accentColor)}
      role="button"
      tabIndex={0}
      aria-label={stepType.label}
      aria-disabled={isDisabled || undefined}
      aria-describedby={describedBy}
    >
      <Stack hasGutter>
        <StackItem>
          <Split hasGutter>
            <SplitItem isFilled={false} style={{ width: '2rem', flexShrink: 0 }}>
              {renderStepIcon(icon, id, 'list', stepTypeListIconColor(stepType.id, accentColor))}
            </SplitItem>
            <SplitItem isFilled>
              <StepTypeOptionHeading label={stepType.label} showLock={showLock} />
            </SplitItem>
          </Split>
        </StackItem>
        <StepTypeOptionSecondary
          secondaryText={secondaryText}
          secondaryId={secondaryId}
          breadcrumb={stepType.breadcrumb}
        />
      </Stack>
    </SynPanel>
  )

  return withRestrictionTooltip(stepType.restrictionTooltip, card)
}
