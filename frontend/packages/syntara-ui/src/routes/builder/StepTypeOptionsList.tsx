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
} from '@patternfly/react-core'
import type { CSSProperties } from 'react'

import { SynPanel } from '../../components/layout/SynPanel'
import { AAP_STEP_IDS, RegistryStepId } from '../../constants/registryStepIds'
import { renderStepIcon } from '../workflows/canvas/nodes/renderStepIcon'
import { getAddStepPanelColor } from '../workflows/canvas/stepTypeColors'

import type { StepSubtypeDefinition, StepTypeDefinition } from './registry/StepRegistry'
import styles from './StepTypeOptionsList.module.css'
import { resolveIconForType } from './utils/stepIcons'

export type StepTypeOption = Pick<
  StepTypeDefinition | StepSubtypeDefinition,
  'id' | 'label' | 'icon' | 'description'
> & {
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
  return props.stepTypes.map((stepType) => {
    const { icon, id } = resolveIconForType({ stepTypeId: stepType.id })
    const accentColor = getAddStepPanelColor(stepType.id)
    // AAP steps use gray icons (no color tint)
    const isAAPStep = AAP_STEP_IDS.has(stepType.id as (typeof RegistryStepId)[keyof typeof RegistryStepId])
    const iconColor = isAAPStep ? undefined : accentColor
    const stepIcon = renderStepIcon(icon, id, 'list', iconColor)
    const secondaryText = stepType.breadcrumb ?? stepType.description
    const secondaryId = secondaryText ? `step-type-secondary-${stepType.id}` : undefined
    const describedBy = [secondaryId, props.describedById].filter(Boolean).join(' ') || undefined

    return (
      <StackItem key={stepType.id}>
        <SynPanel
          variant="bordered"
          isGlass={false}
          isScrollable={false}
          onClick={() => props.onSelect(stepType.id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              props.onSelect(stepType.id)
            }
          }}
          className={accentColor ? styles.stepTypeOption : undefined}
          style={{
            cursor: 'pointer',
            ...(accentColor ? ({ '--step-type-accent': accentColor } as CSSProperties) : {}),
          }}
          role="button"
          tabIndex={0}
          aria-label={stepType.label}
          aria-describedby={describedBy}
        >
          <Stack hasGutter>
            <StackItem>
              <Split hasGutter>
                <SplitItem isFilled={false} style={{ width: '2rem', flexShrink: 0 }}>
                  {stepIcon}
                </SplitItem>
                <SplitItem isFilled>
                  <Flex
                    alignItems={{ default: 'alignItemsCenter' }}
                    gap={{ default: 'gapSm' }}
                    flexWrap={{ default: 'wrap' }}
                  >
                    <FlexItem flex={{ default: 'flexNone' }}>
                      <Title headingLevel="h3" size="md">
                        {stepType.label}
                      </Title>
                    </FlexItem>
                  </Flex>
                </SplitItem>
              </Split>
            </StackItem>
            {secondaryText ? (
              <StackItem>
                <Content
                  id={secondaryId}
                  data-testid={stepType.breadcrumb ? 'step-type-breadcrumb' : 'step-type-description'}
                  component={ContentVariants.small}
                  className={stepType.breadcrumb ? styles.breadcrumb : undefined}
                >
                  {secondaryText}
                </Content>
              </StackItem>
            ) : null}
          </Stack>
        </SynPanel>
      </StackItem>
    )
  })
}
