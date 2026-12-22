import { Button, EmptyState, EmptyStateActions, EmptyStateBody, EmptyStateFooter } from '@patternfly/react-core'
import { RhUiSearchIcon } from '@patternfly/react-icons'

type AddStepSearchEmptyStateProps = {
  onClearSearch: () => void
}

export function AddStepSearchEmptyState({ onClearSearch }: Readonly<AddStepSearchEmptyStateProps>) {
  return (
    <EmptyState headingLevel="h3" titleText="No matching steps" icon={RhUiSearchIcon} variant="xs">
      <EmptyStateBody>No steps match your search. Try a different term or clear the search.</EmptyStateBody>
      <EmptyStateFooter>
        <EmptyStateActions>
          <Button variant="link" onClick={onClearSearch}>
            Clear search
          </Button>
        </EmptyStateActions>
      </EmptyStateFooter>
    </EmptyState>
  )
}
