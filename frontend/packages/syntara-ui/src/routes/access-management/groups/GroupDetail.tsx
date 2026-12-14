import {
  Badge,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Flex,
  FlexItem,
  Label,
  Tab,
  TabTitleText,
} from '@patternfly/react-core'
import { RhUiEditIcon, RhUiTrashIcon } from '@patternfly/react-icons'
import type { Group } from '@syntara/contracts'
import { Outlet, useNavigate, useParams } from '@tanstack/react-router'
import { createContext, use, useMemo, useState, type ReactNode } from 'react'

import { AppRoute } from '../../../app/AppRoute'
import { breadcrumbsGroupDetail, breadcrumbsGroupDetailEarlyShell } from '../../../app/breadcrumbBuilders'
import { SynConfirmationDialog } from '../../../components/dialogs/SynConfirmationDialog'
import { DisabledWithTooltip } from '../../../components/DisabledWithTooltip'
import { IconLabel } from '../../../components/IconLabel'
import { SynPage, SynPageBody } from '../../../components/layout/SynPage'
import { SynPageHeader } from '../../../components/layout/SynPageHeader'
import { SynDetailsPanel, SynDetailsPanelTabs } from '../../../components/panels/detail/SynDetailsPanel'
import { SynListPanelView } from '../../../components/panels/list/SynListPanel'
import { useQueryState } from '../../../components/states/useQueryState'
import { SynButton } from '../../../components/SynButton'
import { SynKebabMenu } from '../../../components/SynKebabMenu'
import { SynPageTitle } from '../../../components/SynPageTitle'
import { DateCell } from '../../../components/table/DateCell'
import { useDeleteAction } from '../../../hooks/useDeleteAction'
import { useDialogState } from '../../../hooks/useDialogState'
import { detachPromise } from '../../../utils/detachPromise'
import { useDocLink } from '../../../utils/docs/useDocLink'
import { accessClient } from '../../access/accessClient'
import { BUILTIN_AUTHENTICATED_GROUP_NAME } from '../adminConstants'
import { DetailPageShell } from '../DetailPageShell'
import { GroupFormModal } from '../GroupFormModal'
import { RoleAssignmentsPanel } from '../RoleAssignmentsPanel'
import { RolePrincipalType } from '../RoleAssignmentTypes'
import { useGroupPermissions } from '../useGroupPermissions'

import { GroupMembersPanel } from './GroupMembersPanel'
import { GroupNotFoundState } from './GroupNotFoundState'
import { useGroupDetailPermissions } from './useGroupDetailPermissions'

function GroupDetailsTab({ group }: Readonly<{ group: Group }>) {
  return (
    <DescriptionList isHorizontal isAutoColumnWidths>
      <DescriptionListGroup>
        <DescriptionListTerm>Name</DescriptionListTerm>
        <DescriptionListDescription>
          <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
            <FlexItem>{group.name}</FlexItem>
            {group.is_builtin && <Label isCompact>Built-in</Label>}
          </Flex>
        </DescriptionListDescription>
      </DescriptionListGroup>
      <DescriptionListGroup>
        <DescriptionListTerm>Description</DescriptionListTerm>
        <DescriptionListDescription>{group.description ?? '-'}</DescriptionListDescription>
      </DescriptionListGroup>
      <DescriptionListGroup>
        <DescriptionListTerm>Created</DescriptionListTerm>
        <DescriptionListDescription>
          <DateCell dateString={group.created_at} />
        </DescriptionListDescription>
      </DescriptionListGroup>
      <DescriptionListGroup>
        <DescriptionListTerm>Updated</DescriptionListTerm>
        <DescriptionListDescription>
          <DateCell dateString={group.updated_at} />
        </DescriptionListDescription>
      </DescriptionListGroup>
    </DescriptionList>
  )
}

function GroupDetailToolbar({
  permissions,
  onEdit,
  onDelete,
}: Readonly<{
  permissions: ReturnType<typeof useGroupPermissions>
  onEdit: () => void
  onDelete: () => void
}>) {
  return (
    <>
      <DisabledWithTooltip isDisabled={!permissions.canUpdate} content={permissions.tooltips.update}>
        <SynButton
          variant="primary"
          icon={<RhUiEditIcon />}
          isAriaDisabled={!permissions.canUpdate}
          onClick={permissions.canUpdate ? onEdit : undefined}
        >
          Edit group
        </SynButton>
      </DisabledWithTooltip>
      <SynKebabMenu
        actions={[
          {
            key: 'delete',
            title: <IconLabel icon={<RhUiTrashIcon />}>Delete group</IconLabel>,
            isDanger: true,
            onClick: permissions.canDelete ? onDelete : undefined,
            isAriaDisabled: !permissions.canDelete,
            tooltipProps: permissions.canDelete ? undefined : { content: permissions.tooltips.delete },
          },
        ]}
        aria-label="Group actions"
      />
    </>
  )
}

function GroupTabBar({
  basePath,
  showMembers,
  showAssignments,
  memberCount,
  roleAssignmentCount,
  renderPanel,
}: Readonly<{
  basePath: string
  showMembers: boolean
  showAssignments: boolean
  memberCount: number
  roleAssignmentCount: number
  renderPanel: () => ReactNode
}>) {
  const validTabs = useMemo(() => {
    const tabs: string[] = ['details']
    if (showMembers) tabs.push('members')
    if (showAssignments) tabs.push('roles')
    return tabs
  }, [showMembers, showAssignments])
  return (
    <SynDetailsPanelTabs
      basePath={basePath}
      defaultTab="details"
      validTabs={validTabs}
      aria-label="Group details"
      routePanelLayout="detail"
      renderPanel={renderPanel}
    >
      <Tab eventKey="details" title={<TabTitleText>Details</TabTitleText>} />
      {showMembers && (
        <Tab
          eventKey="members"
          title={
            <TabTitleText>
              Members <Badge isRead>{memberCount}</Badge>
            </TabTitleText>
          }
        />
      )}
      {showAssignments && (
        <Tab
          eventKey="roles"
          title={
            <TabTitleText>
              Assignments <Badge isRead>{roleAssignmentCount}</Badge>
            </TabTitleText>
          }
        />
      )}
    </SynDetailsPanelTabs>
  )
}

type GroupDetailRouteContextValue = {
  group: Group
  groupId: string
  showMembers: boolean
  showAssignments: boolean
  onMembersChange: () => void
}

const GroupDetailRouteContext = createContext<GroupDetailRouteContextValue | null>(null)

function useGroupDetailRouteContext() {
  const context = use(GroupDetailRouteContext)
  if (!context) throw new Error('Group detail tab routes must be rendered inside GroupDetail')
  return context
}

const noop = () => {}

export function GroupDetailDetailsTabRoute() {
  const { group } = useGroupDetailRouteContext()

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
      body={<GroupDetailsTab group={group} />}
    />
  )
}

export function GroupDetailMembersTabRoute() {
  const { groupId, showMembers, onMembersChange } = useGroupDetailRouteContext()
  if (!showMembers) return null

  return (
    <SynListPanelView
      tabKey="members"
      tabLabel="Members"
      isPending={false}
      error={null}
      isEmpty={false}
      hasActiveFilters={false}
      onRetry={noop}
      onClearAllFilters={noop}
      body={<GroupMembersPanel groupId={groupId} onMembershipChange={onMembersChange} />}
    />
  )
}

export function GroupDetailAssignmentsTabRoute() {
  const { groupId, showAssignments } = useGroupDetailRouteContext()
  if (!showAssignments) return null

  return (
    <RoleAssignmentsPanel
      principalType={RolePrincipalType.GROUP}
      principalId={groupId}
      tabKey="roles"
      tabLabel="Assignments"
    />
  )
}

export function GroupDetailUnknownTabRoute() {
  return null
}

function useGroupQueries(groupId: string | undefined) {
  const groupQuery = accessClient.useQuery(
    'get',
    '/groups/{group_id}',
    { params: { path: { group_id: groupId ?? '' } } },
    { enabled: !!groupId, retry: false }
  )

  const isAuthenticated = groupQuery.data?.name === BUILTIN_AUTHENTICATED_GROUP_NAME

  const membersQuery = accessClient.useQuery(
    'get',
    '/groups/{group_id}/members',
    { params: { path: { group_id: groupId ?? '' } } },
    { enabled: !!groupId && !isAuthenticated }
  )

  const roleAssignmentsQuery = accessClient.useQuery(
    'get',
    '/groups/{group_id}/role_assignments',
    { params: { path: { group_id: groupId ?? '' } } },
    { enabled: !!groupId }
  )

  const membersData = membersQuery.data
  const memberCount = membersData?.total ?? membersData?.resources?.length ?? 0
  const roleAssignmentCount = roleAssignmentsQuery.data?.total ?? roleAssignmentsQuery.data?.resources?.length ?? 0

  return { groupQuery, membersQuery, isAuthenticated, memberCount, roleAssignmentCount }
}

export function GroupDetail() {
  const navigate = useNavigate()
  const groupsDocLink = useDocLink('groups')
  const { groupId }: { groupId: string } = useParams({ strict: false })
  const basePath = AppRoute.AccessManagement.GroupDetail.replace(':groupId', groupId ?? '')
  const [editModalOpen, setEditModalOpen] = useState(false)
  const deleteDialog = useDialogState<Group>()

  const groupPermissions = useGroupPermissions()
  const { mutate: deleteGroup } = accessClient.useMutation('delete', '/groups/{group_id}')
  const { groupQuery, membersQuery, isAuthenticated, memberCount, roleAssignmentCount } = useGroupQueries(groupId)
  const refetchMembers = membersQuery.refetch
  const { canReadMembers, canReadAssignments, isLoading: permissionsLoading } = useGroupDetailPermissions()

  const showMembers = !isAuthenticated && (permissionsLoading || canReadMembers)
  const showAssignments = permissionsLoading || canReadAssignments

  const navigateBack = () => detachPromise(navigate({ to: AppRoute.AccessManagement.Groups }))

  const handleDelete = useDeleteAction({
    deleteFn: deleteGroup,
    buildParams: (group: Group) => ({ params: { path: { group_id: group.id } } }),
    entityLabel: 'group',
    getItemName: (group: Group) => group.name,
    onSuccess: navigateBack,
    onSettled: deleteDialog.close,
  })

  const groupData = groupQuery.data
  const groupDetailRouteContextValue = useMemo<GroupDetailRouteContextValue | null>(() => {
    if (!groupData) return null
    return {
      group: groupData as Group,
      groupId: groupId ?? '',
      showMembers,
      showAssignments,
      onMembersChange: () => detachPromise(refetchMembers()),
    }
  }, [groupData, groupId, showMembers, showAssignments, refetchMembers])
  const refetchGroup = groupQuery.refetch
  const queryState = useQueryState(groupQuery, {
    title: 'Error loading group',
    onRetry: () => {
      detachPromise(refetchGroup())
    },
  })

  if (groupQuery.error) {
    return (
      <DetailPageShell title="Group Details" breadcrumbs={breadcrumbsGroupDetailEarlyShell()}>
        <GroupNotFoundState
          backTo={AppRoute.AccessManagement.Groups}
          onRetry={() => {
            detachPromise(refetchGroup())
          }}
        />
      </DetailPageShell>
    )
  }

  if (queryState) {
    return (
      <DetailPageShell title="Group Details" breadcrumbs={breadcrumbsGroupDetailEarlyShell()}>
        {queryState}
      </DetailPageShell>
    )
  }

  if (!groupData || !groupDetailRouteContextValue) return null

  const groupCrumbs = breadcrumbsGroupDetail(groupData.name)

  return (
    <SynPage>
      <SynPageTitle segments={[groupData.name, 'Groups']} />
      <SynPageHeader
        title={groupData.name}
        docLink={groupsDocLink}
        breadcrumbs={groupCrumbs}
        toolbar={
          !groupData.is_builtin ? (
            <GroupDetailToolbar
              permissions={groupPermissions}
              onEdit={() => setEditModalOpen(true)}
              onDelete={() => deleteDialog.open(groupData as Group)}
            />
          ) : undefined
        }
      />
      <SynPageBody>
        <SynDetailsPanel>
          <GroupTabBar
            basePath={basePath}
            showMembers={showMembers}
            showAssignments={showAssignments}
            memberCount={memberCount}
            roleAssignmentCount={roleAssignmentCount}
            renderPanel={() => (
              <GroupDetailRouteContext.Provider value={groupDetailRouteContextValue}>
                <Outlet />
              </GroupDetailRouteContext.Provider>
            )}
          />
        </SynDetailsPanel>
      </SynPageBody>

      <GroupFormModal
        group={groupData as Group}
        isOpen={editModalOpen}
        onClose={() => setEditModalOpen(false)}
        onSuccess={() => {
          detachPromise(groupQuery.refetch())
        }}
      />

      {!groupData.is_builtin && (
        <SynConfirmationDialog
          isOpen={deleteDialog.isOpen}
          onClose={deleteDialog.close}
          onConfirm={() => handleDelete(deleteDialog.item)}
          title="Delete group?"
          confirmLabel="Delete group"
          confirmVariant="danger"
          titleIconVariant="warning"
          destructiveAcknowledgement={{
            checkboxId: 'delete-group-detail-ack',
            label: 'I understand this group will be permanently deleted.',
          }}
        >
          The group <strong>{deleteDialog.item?.name}</strong> will be deleted. This cannot be undone.
        </SynConfirmationDialog>
      )}
    </SynPage>
  )
}
