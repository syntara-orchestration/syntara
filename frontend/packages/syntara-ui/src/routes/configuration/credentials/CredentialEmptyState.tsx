import { EmptyState, EmptyStateActions, EmptyStateBody, EmptyStateFooter } from '@patternfly/react-core'
import { PlusCircleIcon, RhUiAddIcon } from '@patternfly/react-icons'

import { SynButton } from '../../../components/SynButton'

type CredentialEmptyStateProps = {
  onCreateCredential?: () => void
}

export function CredentialEmptyState({ onCreateCredential }: Readonly<CredentialEmptyStateProps>) {
  return (
    <EmptyState headingLevel="h2" icon={PlusCircleIcon} titleText="No credentials yet">
      <EmptyStateBody>
        Credentials provide secure authentication for workflows, integrations, and AI agents. Create your first
        credential to get started.
      </EmptyStateBody>
      {onCreateCredential && (
        <EmptyStateFooter>
          <EmptyStateActions>
            <SynButton variant="primary" icon={<RhUiAddIcon />} onClick={onCreateCredential}>
              Create credential
            </SynButton>
          </EmptyStateActions>
        </EmptyStateFooter>
      )}
    </EmptyState>
  )
}
