import { Stack, StackItem, Title } from '@patternfly/react-core'

import styles from './AddStepPanel.module.css'
import type { AddStepSearchResultGroup } from './buildAddStepSearchItems'
import { StepTypeOptionsList } from './StepTypeOptionsList'

type AddStepSearchResultsProps = {
  groups: AddStepSearchResultGroup[]
  onSelect: (resultId: string) => void
}

export function AddStepSearchResults({ groups, onSelect }: Readonly<AddStepSearchResultsProps>) {
  return groups.map((group) => {
    if (group.kind === 'item') {
      const { item } = group
      return (
        <StepTypeOptionsList
          key={item.id}
          stepTypes={[
            {
              id: item.id,
              label: item.label,
              icon: item.icon,
              description: item.description,
              breadcrumb: item.breadcrumb,
            },
          ]}
          onSelect={onSelect}
        />
      )
    }

    const headingId = `add-step-group-${group.stepTypeId}`

    return (
      <StackItem key={group.stepTypeId} className={styles.searchResultGroup}>
        <Stack hasGutter>
          <StackItem>
            <Title id={headingId} headingLevel="h3" size="md" className={styles.searchResultGroupHeading}>
              {group.heading}
            </Title>
          </StackItem>
          <StackItem className={styles.searchResultGroupItems}>
            <Stack hasGutter>
              <StepTypeOptionsList
                describedById={headingId}
                stepTypes={group.items.map((item) => ({
                  id: item.id,
                  label: item.label,
                  icon: item.icon,
                  // Group heading already shows the category; prefer the step description.
                  description: item.description,
                }))}
                onSelect={onSelect}
              />
            </Stack>
          </StackItem>
        </Stack>
      </StackItem>
    )
  })
}
