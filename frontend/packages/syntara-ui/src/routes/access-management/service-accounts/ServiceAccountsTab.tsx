import { Content, Switch, Truncate } from '@patternfly/react-core'
import { RhUiAddIcon, RhUiEditFillIcon, RhUiTrashIcon } from '@patternfly/react-icons'
import { Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table'
import { useCallback, useMemo } from 'react'
import type { ReactNode } from 'react'

import { SynConfirmationDialog } from '../../../components/dialogs/SynConfirmationDialog'
import { DisabledWithTooltip } from '../../../components/DisabledWithTooltip'
import { IconLabel } from '../../../components/IconLabel'
import { SynListPanelTable, SynListPanelToolbar, SynListPanelView } from '../../../components/panels/list/SynListPanel'
import { SynEmptyStateNoData } from '../../../components/states/SynEmptyStateNoData'
import { SynButton } from '../../../components/SynButton'
import type { KebabAction } from '../../../components/SynKebabMenu'
import { SynKebabMenu } from '../../../components/SynKebabMenu'
import { SynLink } from '../../../components/SynLink'
import { DateCell } from '../../../components/table/DateCell'
import { useCursorPagination, useCursorReset } from '../../../hooks/useCursorPagination'
import { useDeleteAction } from '../../../hooks/useDeleteAction'
import { useDialogState } from '../../../hooks/useDialogState'
import { useMutationErrorHandler } from '../../../hooks/useMutationErrorHandler'
import { useTableSort } from '../../../hooks/useTableSort'
import { FilterOperatorEnum, FilterTypeEnum } from '../../../types/filters'
import type { FilterFieldDefinition } from '../../../types/filters'
import { detachPromise } from '../../../utils/detachPromise'
import { accessClient } from '../../access/accessClient'
import { getProjectDetailPath, getServiceAccountDetailPath } from '../accessManagementPaths'

import { CreateServiceAccountModal } from './CreateServiceAccountModal'
import { EditServiceAccountModal } from './EditServiceAccountModal'
import type { ServiceAccountRead } from './serviceAccountTypes'
import { useServiceAccountPermissions } from './useServiceAccountPermissions'

const SORT_FIELDS = ['name', 'created_at', 'last_authenticated_at'] as const

const filterFieldDefinitions: FilterFieldDefinition[] = [
  {
    key: 'name',
    label: 'Name',
    type: FilterTypeEnum.TEXT,
    operators: [FilterOperatorEnum.CONTAINS],
    defaultOperator: FilterOperatorEnum.CONTAINS,
    placeholder: 'Filter by name',
  },
  {
    key: 'status',
    label: 'Status',
    type: FilterTypeEnum.SELECT,
    operators: [FilterOperatorEnum.EQ],
    defaultOperator: FilterOperatorEnum.EQ,
    options: [
      { label: 'Enabled', value: 'active' },
      { label: 'Disabled', value: 'disabled' },
    ],
  },
]

function getRowActions(
  sa: ServiceAccountRead,
  onEdit: (sa: ServiceAccountRead) => void,
  onDelete: (sa: ServiceAccountRead) => void,
  permissions: ReturnType<typeof useServiceAccountPermissions>
): KebabAction[] {
  return [
    {
      key: 'edit',
      title: <IconLabel icon={<RhUiEditFillIcon />}>Edit service account</IconLabel>,
      isAriaDisabled: !permissions.canUpdate,
      tooltipProps: permissions.canUpdate ? undefined : { content: permissions.tooltips.update },
      onClick: () => onEdit(sa),
    },
    { key: 'separator', isSeparator: true },
    {
      key: 'delete',
      title: <IconLabel icon={<RhUiTrashIcon />}>Delete service account</IconLabel>,
      isDanger: true,
      isAriaDisabled: !permissions.canDelete,
      tooltipProps: permissions.canDelete ? undefined : { content: permissions.tooltips.delete },
      onClick: () => onDelete(sa),
    },
  ]
}

/** Renders the owning-project cell: project link when the name is known, the raw ID when it is not, or Global. */
function renderOwningProject(sa: ServiceAccountRead): ReactNode {
  if (sa.project_id && sa.project_name) {
    return <SynLink to={getProjectDetailPath(sa.project_id)}>{sa.project_name}</SynLink>
  }
  if (sa.project_id) {
    return <Truncate content={sa.project_id} />
  }
  return 'Global'
}

function ServiceAccountRow({
  sa,
  onToggleStatus,
  onEdit,
  onDelete,
}: Readonly<{
  sa: ServiceAccountRead
  onToggleStatus: (sa: ServiceAccountRead) => void
  onEdit: (sa: ServiceAccountRead) => void
  onDelete: (sa: ServiceAccountRead) => void
}>) {
  const permissions = useServiceAccountPermissions({
    resourceProject: sa.project_id,
  })

  return (
    <Tr>
      <Td dataLabel="Name">
        <SynLink to={getServiceAccountDetailPath(sa.id)}>
          <Truncate content={sa.name} />
        </SynLink>
      </Td>
      <Td dataLabel="Owning project">{renderOwningProject(sa)}</Td>
      <Td dataLabel="Created">
        <DateCell dateString={sa.created_at} />
      </Td>
      <Td dataLabel="Last authenticated">
        {sa.last_authenticated_at ? <DateCell dateString={sa.last_authenticated_at} /> : 'Never'}
      </Td>
      <Td dataLabel="State">
        <Switch
          id={`sa-toggle-${sa.id}`}
          label={sa.status === 'active' ? 'Enabled' : 'Disabled'}
          isChecked={sa.status === 'active'}
          // Gate with isDisabled (not a missing onChange) so useCanI's safe-false
          // window can't swallow clicks before permission resolves.
          isDisabled={sa.status === 'active' ? !permissions.canDisable : !permissions.canEnable}
          onChange={() => onToggleStatus(sa)}
          aria-label={`Toggle ${sa.name} status`}
        />
      </Td>
      <Td isActionCell>
        <SynKebabMenu
          actions={getRowActions(sa, onEdit, onDelete, permissions)}
          aria-label={`Actions for ${sa.name}`}
        />
      </Td>
    </Tr>
  )
}

function ServiceAccountTableBody({
  serviceAccounts,
  onToggleStatus,
  onEdit,
  onDelete,
}: Readonly<{
  serviceAccounts: ServiceAccountRead[]
  onToggleStatus: (sa: ServiceAccountRead) => void
  onEdit: (sa: ServiceAccountRead) => void
  onDelete: (sa: ServiceAccountRead) => void
}>) {
  return (
    <Tbody>
      {serviceAccounts.map((sa) => (
        <ServiceAccountRow key={sa.id} sa={sa} onToggleStatus={onToggleStatus} onEdit={onEdit} onDelete={onDelete} />
      ))}
    </Tbody>
  )
}

function useDeleteServiceAccount(onSuccess: () => void, onSettled: () => void) {
  const { mutate: deleteServiceAccount } = accessClient.useMutation('delete', '/service_accounts/{service_account_id}')

  return useDeleteAction({
    deleteFn: deleteServiceAccount,
    buildParams: (sa: ServiceAccountRead) => ({
      params: { path: { service_account_id: sa.id } },
    }),
    entityLabel: 'service account',
    getItemName: (sa: ServiceAccountRead) => sa.name,
    onSuccess,
    onSettled,
  })
}

export function ServiceAccountsTab() {
  const permissions = useServiceAccountPermissions()

  const {
    cursor,
    resetPagination,
    filters,
    hasActiveFilters,
    queryParams,
    handleFilterChange,
    handleClearAllFilters,
    getFooterProps,
  } = useCursorPagination()

  const { activeSortIndex, sortDirection, getSortParams } = useTableSort({
    initialDirection: 'asc',
  })

  const finalQueryParams = useMemo(() => {
    const field = SORT_FIELDS[activeSortIndex] ?? 'name'
    const sort = sortDirection === 'desc' ? `-${field}` : field
    return { ...queryParams, sort }
  }, [activeSortIndex, sortDirection, queryParams])

  const query = accessClient.useQuery('get', '/service_accounts', {
    params: { query: finalQueryParams },
  })
  const serviceAccounts = query.data?.resources ?? []
  const refetch = useCallback(() => detachPromise(query.refetch()), [query])

  useCursorReset({
    itemCount: serviceAccounts.length,
    hasActiveFilters,
    cursor,
    isFetching: query.isFetching,
    resetPagination,
  })

  const createDialog = useDialogState()
  const deleteDialog = useDialogState<ServiceAccountRead>()
  const editDialog = useDialogState<ServiceAccountRead>()
  const disableDialog = useDialogState<ServiceAccountRead>()

  const handleDelete = useDeleteServiceAccount(refetch, deleteDialog.close)

  const handleMutationError = useMutationErrorHandler()

  const { mutate: enableServiceAccount } = accessClient.useMutation(
    'post',
    '/service_accounts/{service_account_id}/enable'
  )
  const { mutate: disableServiceAccount } = accessClient.useMutation(
    'post',
    '/service_accounts/{service_account_id}/disable'
  )

  const handleToggleStatus = useCallback(
    (sa: ServiceAccountRead) => {
      if (sa.status === 'active') {
        disableDialog.open(sa)
        return
      }
      enableServiceAccount(
        { params: { path: { service_account_id: sa.id } } },
        {
          onSuccess: () => detachPromise(query.refetch()),
          onError: handleMutationError({ title: 'Failed to enable service account' }),
        }
      )
    },
    [query, enableServiceAccount, disableDialog, handleMutationError]
  )

  const handleDisable = useCallback(() => {
    const sa = disableDialog.item
    if (!sa) return
    disableServiceAccount(
      { params: { path: { service_account_id: sa.id } } },
      {
        onSuccess: () => detachPromise(query.refetch()),
        onError: handleMutationError({ title: 'Failed to disable service account' }),
        onSettled: () => disableDialog.close(),
      }
    )
  }, [disableServiceAccount, disableDialog, query, handleMutationError])

  return (
    <>
      <SynListPanelView
        tabKey="service-accounts"
        tabLabel="Service accounts"
        isPending={query.isPending}
        isFetching={query.isFetching}
        error={query.error}
        onRetry={refetch}
        isEmpty={serviceAccounts.length === 0}
        hasActiveFilters={hasActiveFilters}
        onClearAllFilters={handleClearAllFilters}
        noDataState={
          <SynEmptyStateNoData
            title="No service accounts yet"
            description="Service accounts provide programmatic access for external applications using OAuth 2.0 client credentials."
            buttonText="Create service account"
            addData={permissions.canCreate ? () => createDialog.open(undefined) : undefined}
          />
        }
        toolbar={
          serviceAccounts.length > 0 || hasActiveFilters ? (
            <SynListPanelToolbar
              filters={filters}
              filterDefinitions={filterFieldDefinitions}
              onFilterChange={handleFilterChange}
              clearAllFilters={handleClearAllFilters}
              actions={
                <DisabledWithTooltip isDisabled={!permissions.canCreate} content={permissions.tooltips.create}>
                  <SynButton
                    variant="primary"
                    icon={<RhUiAddIcon />}
                    isAriaDisabled={!permissions.canCreate}
                    onClick={permissions.canCreate ? () => createDialog.open(undefined) : undefined}
                  >
                    Create service account
                  </SynButton>
                </DisabledWithTooltip>
              }
            />
          ) : undefined
        }
        body={
          <>
            <Content>
              Service accounts provide programmatic access for external applications using OAuth 2.0 client credentials.
            </Content>
            <SynListPanelTable caption="Service accounts" footer={getFooterProps(query.data)}>
              <Thead>
                <Tr>
                  <Th width={20} sort={getSortParams(0)}>
                    Name
                  </Th>
                  <Th width={20}>Owning project</Th>
                  <Th width={20} sort={getSortParams(1)}>
                    Created
                  </Th>
                  <Th width={20} sort={getSortParams(2)}>
                    Last authenticated
                  </Th>
                  <Th width={10}>State</Th>
                  <Th width={10} screenReaderText="Actions" />
                </Tr>
              </Thead>
              <ServiceAccountTableBody
                serviceAccounts={serviceAccounts}
                onToggleStatus={handleToggleStatus}
                onEdit={editDialog.open}
                onDelete={deleteDialog.open}
              />
            </SynListPanelTable>
          </>
        }
      />

      <CreateServiceAccountModal
        isOpen={createDialog.isOpen}
        onClose={createDialog.close}
        onSuccess={refetch}
        maxLifetimeDays={query.data?.max_lifetime_days}
      />

      {editDialog.item && (
        <EditServiceAccountModal
          serviceAccount={editDialog.item}
          isOpen={editDialog.isOpen}
          onClose={editDialog.close}
          onSuccess={refetch}
        />
      )}

      <SynConfirmationDialog
        isOpen={deleteDialog.isOpen}
        onClose={deleteDialog.close}
        onConfirm={() => handleDelete(deleteDialog.item)}
        title="Delete service account?"
        confirmLabel="Delete service account"
        confirmVariant="danger"
        titleIconVariant="warning"
        destructiveAcknowledgement={{
          checkboxId: 'delete-service-account-ack',
          label: 'I understand this service account will be permanently deleted and all OAuth tokens revoked.',
        }}
      >
        The service account <strong>{deleteDialog.item?.name}</strong> will be deleted. This cannot be undone.
      </SynConfirmationDialog>

      <SynConfirmationDialog
        isOpen={disableDialog.isOpen}
        onClose={disableDialog.close}
        onConfirm={handleDisable}
        title="Disable service account?"
        confirmLabel="Disable service account"
        confirmVariant="primary"
      >
        You are about to disable the service account <strong>{disableDialog.item?.name}</strong>. You can re-enable the
        service account at any time.
      </SynConfirmationDialog>
    </>
  )
}
