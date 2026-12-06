import { Badge, Button, Switch, Tooltip, Truncate } from '@patternfly/react-core'
import { RhUiAddIcon, RhUiCheckCircleIcon, RhUiEditIcon, RhUiTrashIcon } from '@patternfly/react-icons'
import { Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table'
import type { ThProps } from '@patternfly/react-table'
import type { IntegrationsAPI } from '@syntara/contracts'
import { useNavigate } from '@tanstack/react-router'
import { useMemo } from 'react'

import { AppRoute } from '../../../app/AppRoute'
import { integrationsClient } from '../../../client'
import { DisabledWithTooltip } from '../../../components/DisabledWithTooltip'
import { IconLabel } from '../../../components/IconLabel'
import { SynPage, SynPageBody } from '../../../components/layout/SynPage'
import { SynPageHeader } from '../../../components/layout/SynPageHeader'
import {
  SynListPanel,
  SynListPanelTable,
  SynListPanelToolbar,
  SynListPanelView,
} from '../../../components/panels/list/SynListPanel'
import type { KebabAction } from '../../../components/SynKebabMenu'
import { SynKebabMenu } from '../../../components/SynKebabMenu'
import { SynLink } from '../../../components/SynLink'
import { SynPageTitle } from '../../../components/SynPageTitle'
import { DateCell } from '../../../components/table/DateCell'
import { LinkCell } from '../../../components/table/LinkCell'
import { useCursorPagination, useCursorReset } from '../../../hooks/useCursorPagination'
import type { FilterFieldDefinition } from '../../../types/filters'
import { detachPromise } from '../../../utils/detachPromise'
import { useDocLink } from '../../../utils/docs/useDocLink'

import { IntegrationDialogs } from './IntegrationDialogs'
import { IntegrationEmptyState } from './IntegrationEmptyState'
import {
  INTEGRATION_TYPE_LABELS,
  getIntegrationNameFilterDefinition,
  getIntegrationStatusFilterDefinition,
  getIntegrationTypeFilterDefinition,
} from './integrationFilters'
import { integrationDefaultSort, integrationTableColumns } from './integrationTableColumns'
import { getBaseUrl, getEnabledResourceCount } from './integrationUtils'
import { StatusLabel } from './StatusLabel'
import { useIntegrationActions } from './useIntegrationActions'
import { useIntegrationPermissions } from './useIntegrationPermissions'

type IntegrationRead = IntegrationsAPI.components['schemas']['IntegrationRead']

type IntegrationRowActionsContext = {
  onEdit: (item: IntegrationRead) => void
  validateDialog: { open: (item: IntegrationRead) => void }
  deleteDialog: { open: (item: IntegrationRead) => void }
  permissions: ReturnType<typeof useIntegrationPermissions>
}

function buildRowActions(integration: IntegrationRead, ctx: IntegrationRowActionsContext): KebabAction[] {
  const { onEdit, validateDialog, deleteDialog, permissions } = ctx
  return [
    {
      key: 'edit',
      title: <IconLabel icon={<RhUiEditIcon />}>Edit integration</IconLabel>,
      isAriaDisabled: !permissions.canUpdate,
      tooltipProps: permissions.canUpdate ? undefined : { content: permissions.tooltips.update },
      onClick: permissions.canUpdate ? () => onEdit(integration) : undefined,
    },
    {
      key: 'validate',
      title: <IconLabel icon={<RhUiCheckCircleIcon />}>Validate integration</IconLabel>,
      isAriaDisabled: !permissions.canUpdate,
      tooltipProps: permissions.canUpdate ? undefined : { content: permissions.tooltips.validate },
      onClick: permissions.canUpdate ? () => validateDialog.open(integration) : undefined,
    },
    { key: 'separator', isSeparator: true },
    {
      key: 'delete',
      title: <IconLabel icon={<RhUiTrashIcon />}>Delete integration</IconLabel>,
      isDanger: true,
      isAriaDisabled: !permissions.canDelete,
      tooltipProps: permissions.canDelete ? undefined : { content: permissions.tooltips.delete },
      onClick: permissions.canDelete ? () => deleteDialog.open(integration) : undefined,
    },
  ]
}

function IntegrationsTableContent({
  results,
  getSortParams,
  rowActions,
  handleToggleEnabled,
}: Readonly<{
  results: IntegrationRead[]
  getSortParams: (columnField: string) => ThProps['sort']
  rowActions: IntegrationRowActionsContext
  handleToggleEnabled: (integration: IntegrationRead) => void
}>) {
  const { permissions } = rowActions
  return (
    <>
      <Thead>
        <Tr>
          <Th width={20} sort={getSortParams('name')}>
            Server name / ID
          </Th>
          <Th width={10} sort={getSortParams('validation_status')}>
            Status
          </Th>
          <Th width={10} sort={getSortParams('integration_type')}>
            Integration type
          </Th>
          <Th width={15}>API URL</Th>
          <Th width={10}>Enabled resources</Th>
          <Th width={15} sort={getSortParams('last_validated_at')}>
            Last checked
          </Th>
          <Th width={10} sort={getSortParams('enabled')}>
            State
          </Th>
          <Th width={10} screenReaderText="Actions" />
        </Tr>
      </Thead>
      <Tbody>
        {results.map((integration) => (
          <Tr key={integration.id}>
            <Td dataLabel="Name">
              <LinkCell
                href={AppRoute.Configuration.Integrations.Detail.replace(':integrationId', integration.id ?? '')}
              >
                <Truncate content={integration.name ?? ''} />
              </LinkCell>
            </Td>
            <Td dataLabel="Status">
              <StatusLabel
                status={integration.validation_status ?? 'unknown'}
                errorMessage={integration.validation_error}
              />
            </Td>
            <Td dataLabel="Integration type">
              {INTEGRATION_TYPE_LABELS[integration.integration_type ?? ''] ?? integration.integration_type ?? ''}
            </Td>
            <Td dataLabel="API URL">
              <Truncate content={getBaseUrl(integration)} />
            </Td>
            <Td dataLabel="Enabled resources">
              <Badge isRead>{getEnabledResourceCount(integration)}</Badge>
            </Td>
            <Td dataLabel="Last checked">
              <DateCell dateString={integration.last_validated_at} />
            </Td>
            <Td dataLabel="State">
              {permissions.isLoading || !permissions.canUpdate ? (
                <Tooltip content={permissions.tooltips.enable}>
                  <Switch
                    id={`toggle-${integration.id}`}
                    label={integration.enabled ? 'Enabled' : 'Disabled'}
                    isChecked={integration.enabled ?? true}
                    isDisabled
                    aria-label={`Toggle ${integration.name}`}
                  />
                </Tooltip>
              ) : (
                <Switch
                  id={`toggle-${integration.id}`}
                  label={integration.enabled ? 'Enabled' : 'Disabled'}
                  isChecked={integration.enabled ?? true}
                  onChange={() => handleToggleEnabled(integration)}
                  aria-label={`Toggle ${integration.name}`}
                />
              )}
            </Td>
            <Td isActionCell>
              <SynKebabMenu
                actions={buildRowActions(integration, rowActions)}
                aria-label={`Actions for ${integration.name}`}
              />
            </Td>
          </Tr>
        ))}
      </Tbody>
    </>
  )
}

export default function Integrations() {
  const navigate = useNavigate()
  const docLink = useDocLink('integrations')
  const permissions = useIntegrationPermissions()

  const {
    cursor,
    resetPagination,
    filters,
    hasActiveFilters,
    queryParams,
    handleFilterChange,
    handleClearAllFilters,
    getFooterProps,
    getSortParams,
  } = useCursorPagination({
    defaultSort: integrationDefaultSort,
    columns: integrationTableColumns,
  })

  const filterFieldDefinitions = useMemo<FilterFieldDefinition[]>(
    () => [
      getIntegrationNameFilterDefinition(),
      getIntegrationStatusFilterDefinition(),
      getIntegrationTypeFilterDefinition(),
    ],
    []
  )

  const query = integrationsClient.useQuery(
    'get',
    '/integrations',
    {
      params: { query: queryParams },
    },
    {
      refetchInterval: 30_000,
    }
  )

  const {
    validateDialog,
    deleteDialog,
    disableDialog,
    handleValidate,
    handleDelete,
    handleToggleEnabled,
    handleDisable,
  } = useIntegrationActions(() => query.refetch())

  // API order from queryParams.sort — no client-side re-sort
  const results = query.data?.resources ?? []

  useCursorReset({ itemCount: results.length, hasActiveFilters, cursor, isFetching: query.isFetching, resetPagination })

  const isEmpty = results.length === 0

  return (
    <SynPage>
      <SynPageTitle segments={['Integrations']} />
      <SynPageHeader
        title="Integrations"
        docLink={docLink}
        toolbar={
          !isEmpty || hasActiveFilters ? (
            <DisabledWithTooltip isDisabled={!permissions.canCreate} content={permissions.tooltips.create}>
              {permissions.canCreate ? (
                <SynLink to={AppRoute.Configuration.Integrations.Configure} variant="primary" icon={<RhUiAddIcon />}>
                  Configure integration
                </SynLink>
              ) : (
                <Button variant="primary" icon={<RhUiAddIcon />} isAriaDisabled>
                  Configure integration
                </Button>
              )}
            </DisabledWithTooltip>
          ) : undefined
        }
      />

      <SynPageBody>
        <SynListPanel>
          <SynListPanelView
            isPending={query.isPending}
            error={query.error}
            onRetry={() => detachPromise(query.refetch())}
            isEmpty={isEmpty}
            hasActiveFilters={hasActiveFilters}
            onClearAllFilters={handleClearAllFilters}
            noDataState={<IntegrationEmptyState canCreate={permissions.canCreate} />}
            toolbar={
              !isEmpty || hasActiveFilters ? (
                <SynListPanelToolbar
                  filters={filters}
                  filterDefinitions={filterFieldDefinitions}
                  onFilterChange={handleFilterChange}
                  clearAllFilters={handleClearAllFilters}
                />
              ) : undefined
            }
            body={
              <SynListPanelTable caption="Integrations" footer={getFooterProps(query.data)} useFixedLayout={false}>
                <IntegrationsTableContent
                  results={results}
                  getSortParams={getSortParams}
                  rowActions={{
                    onEdit: (integration) => {
                      if (!integration.id) return
                      const editPath = AppRoute.Configuration.Integrations.Edit.replace(
                        ':integrationId',
                        integration.id
                      )
                      detachPromise(navigate({ to: editPath }))
                    },
                    validateDialog,
                    deleteDialog,
                    permissions,
                  }}
                  handleToggleEnabled={handleToggleEnabled}
                />
              </SynListPanelTable>
            }
          />
        </SynListPanel>
      </SynPageBody>

      <IntegrationDialogs
        validateDialog={validateDialog}
        deleteDialog={deleteDialog}
        disableDialog={disableDialog}
        onValidate={handleValidate}
        onDelete={handleDelete}
        onDisable={handleDisable}
      />
    </SynPage>
  )
}
