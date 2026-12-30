import { EmptyState, EmptyStateBody, Flex, FlexItem, StackItem, Truncate } from '@patternfly/react-core'
import { RhUiConnectedIcon, RhUiKeyIcon } from '@patternfly/react-icons'
import { Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { AppRoute } from '../../../app/AppRoute'
import { resolveLinkError } from '../../../app/authErrorMessages'
import { flexCenteredBothAxes } from '../../../app/flexCenteredBothAxes'
import { useAuthProviders } from '../../../app/useAuthProviders'
import { usersClient } from '../../../client'
import { FilterBar } from '../../../components/filters/FilterBar'
import { SynLabel } from '../../../components/labels/SynLabel'
import { SynPanelContentStack } from '../../../components/layout/SynPanelContentStack'
import { ProviderIcon } from '../../../components/ProviderIcon'
import { SynEmptyStateFilter } from '../../../components/states/SynEmptyStateFilter'
import { SynLoadingState } from '../../../components/states/SynLoadingState'
import { useQueryState } from '../../../components/states/useQueryState'
import { SynLink } from '../../../components/SynLink'
import { DateCell } from '../../../components/table/DateCell'
import { SynScrollableTableContainer } from '../../../components/table/SynScrollableTableContainer'
import { useClientPagination } from '../../../hooks/useClientPagination'
import { useMutationErrorHandler } from '../../../hooks/useMutationErrorHandler'
import { useTableSort } from '../../../hooks/useTableSort'
import { useAlerts, type AlertConfig } from '../../../providers/alerts/AlertContext'
import type { FilterConfig, FilterFieldDefinition } from '../../../types/filters'
import { FilterOperatorEnum, FilterTypeEnum } from '../../../types/filters'
import { detachPromise } from '../../../utils/detachPromise'

import { IdentityActionsKebab, IdentityDialogs } from './IdentityDialogs'
import type { UserIdentity } from './identityUtils'
import { applyLocalFilters, useLocalFilterState } from './identityUtils'
import { useUserIdentityPermissions } from './useUserIdentityPermissions'

function getIdentitySortKey(sortIndex: number, identity: UserIdentity): string {
  const keys = [identity.provider_name ?? '', '0', identity.issuer, identity.created_at, identity.last_used_at ?? '']
  return keys[sortIndex] ?? ''
}

const identityFilterDefs: FilterFieldDefinition[] = [
  {
    key: 'provider_name',
    label: 'Provider',
    type: FilterTypeEnum.TEXT,
    operators: [FilterOperatorEnum.CONTAINS],
    defaultOperator: FilterOperatorEnum.CONTAINS,
    placeholder: 'Filter by provider',
  },
]

function useLinkError(showAlert: (config: AlertConfig) => void) {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const error = params.get('link_error')
    if (error) {
      const url = new URL(window.location.href)
      url.searchParams.delete('link_error')
      window.history.replaceState({}, '', url.toString())
      showAlert({ title: 'Failed to link identity', description: resolveLinkError(error), variant: 'danger' })
    }
  }, [showAlert])
}

function ProviderLink({ name, providerId }: { name: string; providerId: string }) {
  return (
    <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
      <FlexItem>
        <ProviderIcon name={name} />
      </FlexItem>
      <FlexItem>
        <SynLink
          to={AppRoute.SystemAdministration.Authentication.IdentityProviderDetail.replace(
            ':providerId',
            providerId
          ).replace('/:tab?', '')}
        >
          {name}
        </SynLink>
      </FlexItem>
    </Flex>
  )
}

function ConnectedIdentityStatusLabel() {
  return (
    <SynLabel variant="outline" status="success" icon={<RhUiConnectedIcon />}>
      Connected
    </SynLabel>
  )
}

function ConnectedIdentityRow({
  identity,
  isLastIdentity,
  isDetaching,
  onDisconnect,
  canDetach,
  detachTooltip,
}: {
  identity: UserIdentity
  isLastIdentity: boolean
  isDetaching: boolean
  onDisconnect: () => void
  canDetach: boolean
  detachTooltip: string
}) {
  return (
    <Tr>
      <Td dataLabel="Provider">
        <ProviderLink name={identity.provider_name ?? ''} providerId={identity.identity_provider_id} />
      </Td>
      <Td dataLabel="Status">
        <ConnectedIdentityStatusLabel />
      </Td>
      <Td dataLabel="Issuer URL">
        <Truncate content={identity.issuer} />
      </Td>
      <Td dataLabel="Linked">
        <DateCell dateString={identity.created_at} />
      </Td>
      <Td dataLabel="Last authenticated">
        <DateCell dateString={identity.last_used_at} />
      </Td>
      <Td isActionCell>
        <IdentityActionsKebab
          kind="connected"
          isLastIdentity={isLastIdentity}
          isDetaching={isDetaching}
          onDisconnect={onDisconnect}
          canDetach={canDetach}
          detachTooltip={detachTooltip}
        />
      </Td>
    </Tr>
  )
}

function IdentityDialogsWrapper({
  identityToDetach,
  isDetaching,
  confirmDetach,
  onCancelDetach,
}: {
  identityToDetach: UserIdentity | null
  isDetaching: boolean
  confirmDetach: () => void
  onCancelDetach: () => void
}) {
  return (
    <IdentityDialogs
      identityToDetach={identityToDetach}
      isDetaching={isDetaching}
      onConfirmDetach={confirmDetach}
      onCancelDetach={onCancelDetach}
    />
  )
}

function getIdentityFilterValue(identity: UserIdentity, key: string): string {
  if (key === 'provider_name') return identity.provider_name ?? ''
  return ''
}

type UserIdentitiesPanelProps = {
  userId: string
  /** Built-in users (e.g. admin) cannot have federated identities attached. */
  isBuiltinUser?: boolean
  /**
   * Whether this user can sign in with a local password (not inferred here — callers must supply).
   * Used so the last linked federated identity cannot be removed when no password fallback exists.
   */
  hasPassword: boolean
}

export function UserIdentitiesPanel({
  userId,
  isBuiltinUser = false,
  hasPassword,
}: Readonly<UserIdentitiesPanelProps>) {
  const identityPermissions = useUserIdentityPermissions()
  const { showAlert } = useAlerts()
  const handleMutationError = useMutationErrorHandler()
  const [identityToDetach, setIdentityToDetach] = useState<UserIdentity | null>(null)
  const identitiesFilter = useLocalFilterState()
  const { setAllFilters } = identitiesFilter
  const { paginate, getFooterProps, resetPage } = useClientPagination()
  const handleFilterChange = useCallback(
    (f: FilterConfig[]) => {
      setAllFilters(f)
      resetPage()
    },
    [setAllFilters, resetPage]
  )
  const { providers, isLoading: isProvidersLoading } = useAuthProviders()
  useLinkError(showAlert)

  const query = usersClient.useQuery(
    'get',
    '/users/{user_id}/identities',
    { params: { path: { user_id: userId } } },
    { refetchOnWindowFocus: 'always' }
  )

  const identities = useMemo(() => query.data?.resources ?? [], [query.data])
  const { mutate: detachIdentity, isPending: isDetaching } = usersClient.useMutation(
    'delete',
    '/users/{user_id}/identities/{identity_id}'
  )

  const filteredRows = applyLocalFilters(identities, identitiesFilter.filters, getIdentityFilterValue)

  const { activeSortIndex, getSortParams, sortData } = useTableSort({
    initialSortIndex: 1,
    initialDirection: 'asc',
    onSortChange: resetPage,
  })
  const sortedRows = sortData(filteredRows, (row) => getIdentitySortKey(activeSortIndex, row))

  const queryState = useQueryState(query, {
    title: 'Error loading identities',
    onRetry: () => detachPromise(query.refetch()),
  })
  if (queryState) return queryState

  const confirmDetach = () => {
    if (!identityToDetach) return
    detachIdentity(
      { params: { path: { user_id: userId, identity_id: identityToDetach.id } } },
      {
        onSuccess: () => {
          showAlert({ title: 'Identity disconnected', variant: 'success', autoDismiss: true })
          detachPromise(query.refetch())
        },
        onError: handleMutationError({ title: 'Failed to disconnect identity' }),
        onSettled: () => setIdentityToDetach(null),
      }
    )
  }

  const hasActiveFilters = identitiesFilter.filters.length > 0
  const showTable = identities.length > 0 || hasActiveFilters

  const dialogs = (
    <IdentityDialogsWrapper
      identityToDetach={identityToDetach}
      isDetaching={isDetaching}
      confirmDetach={confirmDetach}
      onCancelDetach={() => setIdentityToDetach(null)}
    />
  )

  if (isBuiltinUser && identities.length === 0) {
    return (
      <EmptyState headingLevel="h3" titleText="Built-in user" icon={RhUiKeyIcon}>
        <EmptyStateBody>
          The built-in administrator account cannot be linked to external identity providers.
        </EmptyStateBody>
      </EmptyState>
    )
  }

  // Prevent "No identity providers configured yet" from flashing before useAuthProviders settles.
  if (isProvidersLoading && identities.length === 0) return <SynLoadingState />

  if (!showTable) {
    const noProvidersConfigured = providers.length === 0
    return (
      <>
        <EmptyState
          headingLevel="h3"
          titleText={noProvidersConfigured ? 'No identity providers configured yet' : 'No linked identities'}
          icon={RhUiKeyIcon}
        >
          <EmptyStateBody>
            {noProvidersConfigured
              ? 'There are no identity providers configured. Configure an identity provider to enable federated authentication.'
              : 'No external identities are linked to this user. Identity links can no longer be added or transferred through the UI.'}
          </EmptyStateBody>
        </EmptyState>
        {dialogs}
      </>
    )
  }

  return (
    <SynPanelContentStack>
      <StackItem>
        <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapMd' }}>
          <FlexItem grow={{ default: 'grow' }}>
            <FilterBar
              fieldDefinitions={identityFilterDefs}
              filters={identitiesFilter.filters}
              onFilterChange={handleFilterChange}
              showClearAll
            />
          </FlexItem>
        </Flex>
      </StackItem>
      {sortedRows.length === 0 ? (
        <StackItem isFilled style={flexCenteredBothAxes}>
          <SynEmptyStateFilter clearAllFilters={identitiesFilter.clearAllFilters} />
        </StackItem>
      ) : (
        <SynScrollableTableContainer caption="User identities table" footer={getFooterProps(sortedRows.length)}>
          <Thead>
            <Tr>
              <Th sort={getSortParams(0)}>Provider</Th>
              <Th sort={getSortParams(1)}>Status</Th>
              <Th sort={getSortParams(2)}>Issuer URL</Th>
              <Th sort={getSortParams(3)}>Linked</Th>
              <Th sort={getSortParams(4)}>Last authenticated</Th>
              <Th screenReaderText="Actions" />
            </Tr>
          </Thead>
          <Tbody>
            {paginate(sortedRows).map((identity) => (
              <ConnectedIdentityRow
                key={identity.id}
                identity={identity}
                isLastIdentity={identities.length === 1 && !hasPassword}
                isDetaching={isDetaching}
                onDisconnect={() => setIdentityToDetach(identity)}
                canDetach={identityPermissions.canDetach}
                detachTooltip={identityPermissions.tooltips.detach}
              />
            ))}
          </Tbody>
        </SynScrollableTableContainer>
      )}
      {dialogs}
    </SynPanelContentStack>
  )
}
