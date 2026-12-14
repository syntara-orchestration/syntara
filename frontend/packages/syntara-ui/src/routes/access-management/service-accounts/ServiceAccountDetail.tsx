import { DescriptionList, Switch, Tab, TabTitleText, Truncate } from '@patternfly/react-core'
import { RhUiCheckCircleIcon, RhUiEditIcon, RhUiMinusCircleIcon, RhUiTrashIcon } from '@patternfly/react-icons'
import { Outlet, useNavigate, useParams } from '@tanstack/react-router'
import { createContext, use, useCallback, useMemo } from 'react'
import type { ReactNode } from 'react'

import { AppRoute } from '../../../app/AppRoute'
import {
  breadcrumbsServiceAccountDetail,
  breadcrumbsServiceAccountDetailEarlyShell,
} from '../../../app/breadcrumbBuilders'
import { SynDetail } from '../../../components/details/SynDetail'
import { SynConfirmationDialog } from '../../../components/dialogs/SynConfirmationDialog'
import { DisabledWithTooltip } from '../../../components/DisabledWithTooltip'
import { IconLabel } from '../../../components/IconLabel'
import { SynLabel } from '../../../components/labels/SynLabel'
import { SynPage, SynPageBody } from '../../../components/layout/SynPage'
import { SynPageHeader } from '../../../components/layout/SynPageHeader'
import { SynDetailsPanel, SynDetailsPanelTabs } from '../../../components/panels/detail/SynDetailsPanel'
import { SynListPanelView } from '../../../components/panels/list/SynListPanel'
import { useQueryState } from '../../../components/states/useQueryState'
import { SynButton } from '../../../components/SynButton'
import { SynKebabMenu } from '../../../components/SynKebabMenu'
import { SynLink } from '../../../components/SynLink'
import { SynPageTitle } from '../../../components/SynPageTitle'
import { DateCell } from '../../../components/table/DateCell'
import { permissionTooltip } from '../../../hooks/permissionUtils'
import { useDeleteAction } from '../../../hooks/useDeleteAction'
import { useDialogState } from '../../../hooks/useDialogState'
import { useMutationErrorHandler } from '../../../hooks/useMutationErrorHandler'
import { detachPromise } from '../../../utils/detachPromise'
import { useDocLink } from '../../../utils/docs/useDocLink'
import { accessClient } from '../../access/accessClient'
import { getProjectDetailPath } from '../accessManagementPaths'
import { DetailPageShell } from '../DetailPageShell'
import { RoleAssignmentsPanel } from '../RoleAssignmentsPanel'
import { RolePrincipalType } from '../RoleAssignmentTypes'

import { CredentialsTab } from './CredentialsTab'
import { EditServiceAccountModal } from './EditServiceAccountModal'
import { ServiceAccountNotFoundState } from './ServiceAccountNotFoundState'
import type { ServiceAccountRead } from './serviceAccountTypes'
import { useServiceAccountPermissions } from './useServiceAccountPermissions'

/** Renders the owning-project detail: project link when the name is known, the raw ID when it is not, or Global. */
function renderOwningProject(serviceAccount: ServiceAccountRead): ReactNode {
  if (serviceAccount.project_id && serviceAccount.project_name) {
    return <SynLink to={getProjectDetailPath(serviceAccount.project_id)}>{serviceAccount.project_name}</SynLink>
  }
  if (serviceAccount.project_id) {
    return <Truncate content={serviceAccount.project_id} />
  }
  return 'Global'
}

function DetailsTab({ serviceAccount }: Readonly<{ serviceAccount: ServiceAccountRead }>) {
  return (
    <DescriptionList isHorizontal>
      <SynDetail label="Name">{serviceAccount.name}</SynDetail>
      <SynDetail label="Owning project">{renderOwningProject(serviceAccount)}</SynDetail>
      <SynDetail label="Description">{serviceAccount.description}</SynDetail>
      <SynDetail label="State">
        {serviceAccount.status === 'active' ? (
          <SynLabel variant="outline" status="success" icon={<RhUiCheckCircleIcon />}>
            Enabled
          </SynLabel>
        ) : (
          <SynLabel variant="outline" icon={<RhUiMinusCircleIcon />}>
            Disabled
          </SynLabel>
        )}
      </SynDetail>
      <SynDetail label="Created">
        <DateCell dateString={serviceAccount.created_at} />
      </SynDetail>
      <SynDetail label="Last authenticated">
        {serviceAccount.last_authenticated_at ? (
          <DateCell dateString={serviceAccount.last_authenticated_at} />
        ) : (
          'Never'
        )}
      </SynDetail>
    </DescriptionList>
  )
}

function ServiceAccountToolbar({
  permissions,
  isEnabled,
  onToggleStatus,
  onEdit,
  onDelete,
}: Readonly<{
  permissions: ReturnType<typeof useServiceAccountPermissions>
  isEnabled: boolean
  onToggleStatus: () => void
  onEdit: () => void
  onDelete: () => void
}>) {
  const canToggle = isEnabled ? permissions.canDisable : permissions.canEnable
  return (
    <>
      <DisabledWithTooltip
        isDisabled={!canToggle}
        content={permissionTooltip(
          'change the account state',
          isEnabled ? 'service_account:disable' : 'service_account:enable'
        )}
      >
        <Switch
          id="sa-status-toggle"
          label={isEnabled ? 'Enabled' : 'Disabled'}
          isChecked={isEnabled}
          // Gate with isDisabled (not a missing onChange) so useCanI's safe-false
          // window can't swallow clicks before permission resolves.
          isDisabled={!canToggle}
          onChange={onToggleStatus}
          aria-label="Toggle service account status"
        />
      </DisabledWithTooltip>
      <DisabledWithTooltip isDisabled={!permissions.canUpdate} content={permissions.tooltips.update}>
        <SynButton
          variant="primary"
          icon={<RhUiEditIcon />}
          isAriaDisabled={!permissions.canUpdate}
          onClick={permissions.canUpdate ? onEdit : undefined}
        >
          Edit service account
        </SynButton>
      </DisabledWithTooltip>
      <SynKebabMenu
        actions={[
          {
            key: 'delete',
            title: <IconLabel icon={<RhUiTrashIcon />}>Delete service account</IconLabel>,
            isDanger: true,
            onClick: onDelete,
            isAriaDisabled: !permissions.canDelete,
            tooltipProps: permissions.canDelete ? undefined : { content: permissions.tooltips.delete },
          },
        ]}
        aria-label="Service account actions"
      />
    </>
  )
}

type ServiceAccountTab = 'details' | 'credentials' | 'assignments'

const VALID_TABS: ServiceAccountTab[] = ['details', 'credentials', 'assignments']
const noop = () => {}

type ServiceAccountDetailRouteContextValue = {
  serviceAccount: ServiceAccountRead
}

const ServiceAccountDetailRouteContext = createContext<ServiceAccountDetailRouteContextValue | null>(null)

function useServiceAccountDetailRouteContext() {
  const context = use(ServiceAccountDetailRouteContext)
  if (!context) throw new Error('Service account detail tab routes must be rendered inside ServiceAccountDetail')
  return context
}

export function ServiceAccountDetailDetailsTabRoute() {
  const { serviceAccount } = useServiceAccountDetailRouteContext()

  return (
    <SynListPanelView
      tabKey="details"
      tabLabel="Details"
      isPending={false}
      error={null}
      isEmpty={false}
      hasActiveFilters={false}
      onRetry={noop}
      onClearAllFilters={noop}
      body={<DetailsTab serviceAccount={serviceAccount} />}
    />
  )
}

export function ServiceAccountDetailCredentialsTabRoute() {
  const { serviceAccount } = useServiceAccountDetailRouteContext()

  return (
    <CredentialsTab
      serviceAccountId={serviceAccount.id}
      serviceAccountName={serviceAccount.name}
      resourceProject={serviceAccount.project_id}
    />
  )
}

export function ServiceAccountDetailAssignmentsTabRoute() {
  const { serviceAccount } = useServiceAccountDetailRouteContext()

  return (
    <RoleAssignmentsPanel
      principalType={RolePrincipalType.SERVICE_ACCOUNT}
      principalId={serviceAccount.id}
      tabKey="assignments"
      tabLabel="Assignments"
    />
  )
}

export function ServiceAccountDetailUnknownTabRoute() {
  return null
}

export function ServiceAccountDetail() {
  const { serviceAccountId }: { serviceAccountId: string } = useParams({ strict: false })
  const navigate = useNavigate()
  const basePath = AppRoute.AccessManagement.ServiceAccountDetail.replace(':serviceAccountId', serviceAccountId ?? '')
  const docLink = useDocLink('serviceAccounts')
  const editDialog = useDialogState()
  const deleteDialog = useDialogState()
  const disableDialog = useDialogState()

  const saQuery = accessClient.useQuery(
    'get',
    '/service_accounts/{service_account_id}',
    { params: { path: { service_account_id: serviceAccountId ?? '' } } },
    { enabled: !!serviceAccountId, retry: false }
  )

  const serviceAccount = saQuery.data
  const permissions = useServiceAccountPermissions({
    resourceProject: serviceAccount?.project_id,
  })
  const refetchSa = saQuery.refetch

  const navigateBack = useCallback(
    () => detachPromise(navigate({ to: AppRoute.AccessManagement.ServiceAccounts })),
    [navigate]
  )

  const { mutate: deleteServiceAccount } = accessClient.useMutation('delete', '/service_accounts/{service_account_id}')

  const handleDelete = useDeleteAction({
    deleteFn: deleteServiceAccount,
    buildParams: () => ({
      params: { path: { service_account_id: serviceAccountId ?? '' } },
    }),
    entityLabel: 'service account',
    getItemName: () => serviceAccount?.name ?? '',
    onSuccess: navigateBack,
    onSettled: deleteDialog.close,
  })

  const handleMutationError = useMutationErrorHandler()

  const serviceAccountDetailRouteContextValue = useMemo<ServiceAccountDetailRouteContextValue | null>(() => {
    if (!serviceAccount) return null
    return { serviceAccount }
  }, [serviceAccount])

  const { mutate: enableServiceAccount } = accessClient.useMutation(
    'post',
    '/service_accounts/{service_account_id}/enable'
  )
  const { mutate: disableServiceAccount } = accessClient.useMutation(
    'post',
    '/service_accounts/{service_account_id}/disable'
  )

  const handleToggleStatus = () => {
    if (!serviceAccount) return
    if (serviceAccount.status === 'active') {
      disableDialog.open(undefined)
      return
    }
    enableServiceAccount(
      { params: { path: { service_account_id: serviceAccount.id } } },
      {
        onSuccess: () => detachPromise(refetchSa()),
        onError: handleMutationError({ title: 'Failed to enable service account' }),
      }
    )
  }

  const handleDisable = () => {
    if (!serviceAccount) return
    disableServiceAccount(
      { params: { path: { service_account_id: serviceAccount.id } } },
      {
        onSuccess: () => detachPromise(refetchSa()),
        onError: handleMutationError({ title: 'Failed to disable service account' }),
        onSettled: () => disableDialog.close(),
      }
    )
  }

  const queryState = useQueryState(saQuery, {
    title: 'Error loading service account',
    onRetry: () => {
      detachPromise(refetchSa())
    },
  })

  if (saQuery.error) {
    return (
      <DetailPageShell title="Service Account Details" breadcrumbs={breadcrumbsServiceAccountDetailEarlyShell()}>
        <ServiceAccountNotFoundState
          backTo={AppRoute.AccessManagement.ServiceAccounts}
          onRetry={() => {
            detachPromise(refetchSa())
          }}
        />
      </DetailPageShell>
    )
  }

  if (queryState) {
    return (
      <DetailPageShell title="Service Account Details" breadcrumbs={breadcrumbsServiceAccountDetailEarlyShell()}>
        {queryState}
      </DetailPageShell>
    )
  }

  if (!serviceAccount || !serviceAccountDetailRouteContextValue) return null

  const crumbs = breadcrumbsServiceAccountDetail(serviceAccount.name)
  const isEnabled = serviceAccount.status === 'active'

  return (
    <SynPage>
      <SynPageTitle segments={[serviceAccount.name, 'Service Accounts']} />
      <SynPageHeader
        title={serviceAccount.name}
        breadcrumbs={crumbs}
        docLink={docLink}
        toolbar={
          <ServiceAccountToolbar
            permissions={permissions}
            isEnabled={isEnabled}
            onToggleStatus={handleToggleStatus}
            onEdit={() => editDialog.open(undefined)}
            onDelete={() => deleteDialog.open(undefined)}
          />
        }
      />
      <SynPageBody>
        <SynDetailsPanel>
          <SynDetailsPanelTabs
            basePath={basePath}
            defaultTab="details"
            validTabs={VALID_TABS}
            aria-label="Service account details"
            routePanelLayout="detail"
            renderPanel={() => (
              <ServiceAccountDetailRouteContext.Provider value={serviceAccountDetailRouteContextValue}>
                <Outlet />
              </ServiceAccountDetailRouteContext.Provider>
            )}
          >
            <Tab eventKey="details" title={<TabTitleText>Details</TabTitleText>} />
            <Tab eventKey="credentials" title={<TabTitleText>Credentials</TabTitleText>} />
            <Tab eventKey="assignments" title={<TabTitleText>Assignments</TabTitleText>} />
          </SynDetailsPanelTabs>
        </SynDetailsPanel>
      </SynPageBody>

      <EditServiceAccountModal
        serviceAccount={serviceAccount}
        isOpen={editDialog.isOpen}
        onClose={editDialog.close}
        onSuccess={() => {
          detachPromise(saQuery.refetch())
        }}
      />

      <SynConfirmationDialog
        isOpen={deleteDialog.isOpen}
        onClose={deleteDialog.close}
        onConfirm={() => handleDelete(undefined)}
        title="Delete service account?"
        confirmLabel="Delete service account"
        confirmVariant="danger"
        titleIconVariant="warning"
        destructiveAcknowledgement={{
          checkboxId: 'delete-sa-detail-ack',
          label: 'I understand this service account will be permanently deleted and all OAuth tokens revoked.',
        }}
      >
        The service account <strong>{serviceAccount.name}</strong> will be deleted. This cannot be undone.
      </SynConfirmationDialog>

      <SynConfirmationDialog
        isOpen={disableDialog.isOpen}
        onClose={disableDialog.close}
        onConfirm={handleDisable}
        title="Disable service account?"
        confirmLabel="Disable service account"
        confirmVariant="primary"
      >
        You are about to disable the service account <strong>{serviceAccount.name}</strong>. You can re-enable the
        service account at any time.
      </SynConfirmationDialog>
    </SynPage>
  )
}
