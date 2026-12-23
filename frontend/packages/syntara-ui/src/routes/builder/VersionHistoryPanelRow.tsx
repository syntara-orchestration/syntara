import {
  Content,
  ContentVariants,
  Divider,
  Dropdown,
  DropdownGroup,
  DropdownItem,
  DropdownList,
  FlexItem,
  MenuToggle,
  type MenuToggleElement,
  Stack,
  Tooltip,
} from '@patternfly/react-core'
import {
  RhUiDuplicateIcon,
  RhUiEditIcon,
  RhUiEllipsisVerticalFillIcon,
  RhUiExportIcon,
  RhUiExternalLinkIcon,
  RhUiHistoryIcon,
  RhUiPublishIcon,
  RhUiUndoIcon,
} from '@patternfly/react-icons'
import type { WorkflowAPI } from '@syntara/contracts'
import type { ReactNode, Ref } from 'react'

import { AppRoute } from '../../app/AppRoute'
import { SynLink } from '../../components/SynLink'
import { ExecutionTimestamp } from '../../components/table/ExecutionTimestamp'
import { detachPromise } from '../../utils/detachPromise'
import { stepTypeProjectQualifier } from '../../utils/nodeKindDenials'
import { toLinkedUserId, toUserReferenceName } from '../../utils/userReference'

import { formatHistoryDateTime } from './historyDateUtils'
import { resolveVersionStatusForBadge, shouldShowSecondaryVersionDatetime } from './hooks/historyRowModel'
import { useVersionDefinitionPermissions } from './hooks/useVersionDefinitionPermissions'
import { closeWhenDropdownCloses } from './hooks/versionHistoryHelpers'
import styles from './VersionHistoryPanel.module.css'
import { VersionStatusBadge } from './VersionStatusBadge'

type WorkflowVersion = WorkflowAPI.components['schemas']['WorkflowVersionRead']

type VersionKebabToggleProps = Readonly<{
  toggleRef: Ref<MenuToggleElement>
  isOpen: boolean
  onToggle: () => void
  ariaLabel: string
}>

function VersionKebabToggle({ toggleRef, isOpen, onToggle, ariaLabel }: VersionKebabToggleProps) {
  return (
    <MenuToggle
      ref={toggleRef}
      variant="plain"
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
      isExpanded={isOpen}
      aria-label={ariaLabel}
    >
      <RhUiEllipsisVerticalFillIcon />
    </MenuToggle>
  )
}

type VersionKebabMenuProps = Readonly<{
  version: WorkflowVersion
  isOpen: boolean
  onToggle: () => void
  onClose: () => void
  onRestore: () => void
  onExport: () => void
  onOpenInNewWindow: () => void
  onPublish: () => void
  onViewRunHistory: () => void
  hasRunHistory: boolean
  onEdit: () => void
  onDuplicate: () => void
  canEdit: boolean
  canCreate?: boolean
  createTooltip?: string
  editTooltip?: string
  /** Retries the per-version step-type check behind the Duplicate gate; set only when that check failed. */
  onRetryDuplicatePermissions?: () => void
}>

function duplicateActionTooltip(
  canCreate: boolean,
  createTooltip: string | undefined,
  disabledTooltip: { content: string } | undefined
): { content: string } | undefined {
  // An enabled Duplicate carries no tooltip: the tooltip only explains why it is disabled.
  if (canCreate) return undefined
  return createTooltip ? { content: createTooltip } : disabledTooltip
}

type VersionDefinitionPermissions = ReturnType<typeof useVersionDefinitionPermissions>

/** Why a row's Duplicate is disabled by the step types of the version that row copies. */
function duplicateVersionTooltip(permissions: VersionDefinitionPermissions): string {
  if (permissions.isChecking) return 'Checking the selected version step types.'
  if (permissions.isError) return 'Unable to check the selected version step types. Retry the permission check.'
  if (permissions.blockedStepTypes.length > 0) {
    return `You can’t duplicate this version because you don’t have permission to edit one or more steps${stepTypeProjectQualifier(permissions.isProjectScoped)}.`
  }
  return 'Step-type permission is required.'
}

/** Tooltip for a row's Duplicate item, preferring the RBAC create reason over the step-type one. */
function rowDuplicateTooltip(
  canCreate: boolean,
  canDuplicate: boolean,
  createTooltip: string | undefined,
  permissions: VersionDefinitionPermissions
): string | undefined {
  if (!canCreate) return createTooltip
  if (canDuplicate) return undefined
  return duplicateVersionTooltip(permissions)
}

/**
 * Retry for the per-version step-type check behind a row's Duplicate gate. The check's
 * queries do not retry on their own, so a transient failure leaves Duplicate disabled
 * until the user retries it explicitly.
 */
function retryDuplicateCheck(canCreate: boolean, permissions: VersionDefinitionPermissions): (() => void) | undefined {
  if (!canCreate || !permissions.isError) return undefined
  return () => detachPromise(permissions.retry())
}

/** Menu item that reruns a row's failed step-type check; renders nothing while the check holds. */
function RetryStepTypeCheckItem({ onRetry }: Readonly<{ onRetry?: () => void }>) {
  if (!onRetry) return null
  return (
    <DropdownItem key="retry-step-type-permissions" onClick={onRetry}>
      Retry step-type permission check
    </DropdownItem>
  )
}

function VersionKebabMenu({
  version,
  isOpen,
  onToggle,
  onClose,
  onRestore,
  onExport,
  onOpenInNewWindow,
  onPublish,
  onViewRunHistory,
  hasRunHistory,
  onEdit,
  onDuplicate,
  canEdit,
  canCreate = canEdit,
  createTooltip,
  editTooltip,
  onRetryDuplicatePermissions,
}: VersionKebabMenuProps) {
  const ariaLabel = `Actions for version ${version.version}`
  const disabledTooltip = !canEdit && editTooltip ? { content: editTooltip } : undefined
  const isAlreadyPublished = version.status === 'published'
  const publishTooltip =
    disabledTooltip ?? (isAlreadyPublished ? { content: 'This version is already published' } : undefined)
  const renderToggle = (toggleRef: Ref<MenuToggleElement>) => (
    <VersionKebabToggle toggleRef={toggleRef} isOpen={isOpen} onToggle={onToggle} ariaLabel={ariaLabel} />
  )

  return (
    <Dropdown
      isOpen={isOpen}
      onSelect={onClose}
      onOpenChange={(open) => closeWhenDropdownCloses(open, onClose)}
      toggle={renderToggle}
      popperProps={{ position: 'end' }}
    >
      <DropdownGroup label="Views">
        <DropdownList>
          <DropdownItem key="open-new-window" onClick={() => onOpenInNewWindow()} icon={<RhUiExternalLinkIcon />}>
            Open version in new window
          </DropdownItem>
          <DropdownItem
            key="view-run-history"
            onClick={hasRunHistory ? () => onViewRunHistory() : undefined}
            icon={<RhUiHistoryIcon />}
            isAriaDisabled={!hasRunHistory}
            tooltipProps={!hasRunHistory ? { content: 'No runs for this version' } : undefined}
          >
            View run history of this version
          </DropdownItem>
        </DropdownList>
      </DropdownGroup>
      <Divider />
      <DropdownGroup label="Actions">
        <DropdownList>
          <DropdownItem
            key="restore"
            onClick={canEdit ? () => onRestore() : undefined}
            icon={<RhUiUndoIcon />}
            isAriaDisabled={!canEdit}
            tooltipProps={disabledTooltip}
          >
            Restore version
          </DropdownItem>
          <DropdownItem
            key="edit"
            onClick={canEdit ? () => onEdit() : undefined}
            icon={<RhUiEditIcon />}
            isAriaDisabled={!canEdit}
            tooltipProps={disabledTooltip}
          >
            Edit version name and description
          </DropdownItem>
          <RetryStepTypeCheckItem onRetry={onRetryDuplicatePermissions} />
          <DropdownItem
            key="duplicate"
            onClick={canCreate ? () => onDuplicate() : undefined}
            icon={<RhUiDuplicateIcon />}
            isAriaDisabled={!canCreate}
            tooltipProps={duplicateActionTooltip(canCreate, createTooltip, disabledTooltip)}
          >
            Duplicate as new workflow
          </DropdownItem>
          <DropdownItem key="export" onClick={() => onExport()} icon={<RhUiExportIcon />}>
            Export workflow
          </DropdownItem>
          <DropdownItem
            key="publish"
            onClick={() => onPublish()}
            icon={<RhUiPublishIcon />}
            isAriaDisabled={!canEdit || isAlreadyPublished}
            tooltipProps={publishTooltip}
          >
            Publish this version
          </DropdownItem>
        </DropdownList>
      </DropdownGroup>
    </Dropdown>
  )
}

export type VersionHistoryPanelRowProps = Readonly<{
  version: WorkflowVersion
  onSelect: () => void
  onRestore: () => void
  onExport: () => void
  onOpenInNewWindow: () => void
  onPublish: () => void
  onViewRunHistory: () => void
  hasRunHistory: boolean
  onEdit: () => void
  onDuplicate: () => void
  isSelected?: boolean
  isKebabOpen: boolean
  onKebabToggle: () => void
  onKebabClose: () => void
  canEdit?: boolean
  canCreate?: boolean
  createTooltip?: string
  editTooltip?: string
  projectId?: string
  scrollRef?: Ref<HTMLSpanElement>
  qolLayout?: boolean
}>

function VersionCreatedByLink({ userId, name }: Readonly<{ userId: string; name: string }>) {
  return (
    <SynLink to={AppRoute.AccessManagement.UserDetail.replace(':userId', userId)} className={styles.usernameLink}>
      {name}
    </SynLink>
  )
}

function VersionSecondaryLine({
  createdAt,
  createdBy,
  showDatetime,
}: Readonly<{
  createdAt: WorkflowVersion['created_at']
  createdBy: WorkflowVersion['created_by']
  showDatetime: boolean
}>) {
  const creatorName = toUserReferenceName(createdBy)
  const creatorId = toLinkedUserId(createdBy)
  const datetime = showDatetime && createdAt ? <ExecutionTimestamp dateString={createdAt} /> : null
  if (!datetime && !creatorName) return null

  let creator: ReactNode = null
  if (creatorName) {
    creator = creatorId ? <VersionCreatedByLink userId={creatorId} name={creatorName} /> : creatorName
  }

  return (
    <Content component={ContentVariants.small} className={styles.secondaryDatetime}>
      {datetime}
      {datetime && creator ? ' by ' : null}
      {creator}
    </Content>
  )
}

export function VersionHistoryPanelRow({
  version,
  onSelect,
  onRestore,
  onExport,
  onOpenInNewWindow,
  onPublish,
  onViewRunHistory,
  hasRunHistory,
  onEdit,
  onDuplicate,
  isSelected,
  isKebabOpen,
  onKebabToggle,
  onKebabClose,
  canEdit = true,
  canCreate = canEdit,
  createTooltip,
  editTooltip,
  projectId,
  scrollRef,
  qolLayout = false,
}: VersionHistoryPanelRowProps) {
  const badgeStatus = resolveVersionStatusForBadge(version.status)
  const showSecondaryDatetime = shouldShowSecondaryVersionDatetime(version.name, version.created_at)
  const rowLabel =
    version.name || (version.created_at ? formatHistoryDateTime(version.created_at) : `Version ${version.version}`)
  // Duplicate on a version row copies that row's historical definition, so its step-type
  // gate reads that version's own step types — not the latest draft's. The RBAC
  // `workflow:create` check (`canCreate`) still applies; while it denies creation the
  // per-row step-type check stays off, and the RBAC tooltip explains the disabled item.
  const duplicatePermissions = useVersionDefinitionPermissions(version.workflow_definition, projectId, {
    enabled: canCreate,
  })
  const canDuplicateVersion = canCreate && duplicatePermissions.canAuthor
  const duplicateTooltip = rowDuplicateTooltip(canCreate, canDuplicateVersion, createTooltip, duplicatePermissions)
  const retryDuplicatePermissions = retryDuplicateCheck(canCreate, duplicatePermissions)

  return (
    // eslint-disable-next-line syntara/prefer-pf-list-components -- SimpleListItem renders a <button> wrapper, causing invalid nested interactive elements (https://github.com/patternfly/patternfly-react/issues/11368)
    <li className={`pf-v6-c-simple-list__item ${styles.versionRowItem}`}>
      <Tooltip content={rowLabel}>
        <button
          type="button"
          className={`pf-v6-c-simple-list__item-link ${isSelected ? 'pf-m-current' : ''} ${styles.versionRowSelect}`}
          onClick={onSelect}
          data-item-id={version.id}
          aria-label={rowLabel}
          aria-current={isSelected ? 'true' : undefined}
        />
      </Tooltip>
      <span ref={scrollRef} />
      <Stack className={qolLayout ? `${styles.versionRowStack} ${styles.versionRowStackQol}` : styles.versionRowStack}>
        <FlexItem style={{ minWidth: 0 }}>
          <Content component={ContentVariants.p} className={styles.versionTimestamp}>
            {version.name || <ExecutionTimestamp dateString={version.created_at} />}
          </Content>
        </FlexItem>
        <VersionSecondaryLine
          createdAt={version.created_at}
          createdBy={version.created_by}
          showDatetime={showSecondaryDatetime}
        />
        {badgeStatus ? (
          <div className={qolLayout ? `${styles.labelsRow} ${styles.labelsRowQol}` : styles.labelsRow}>
            <VersionStatusBadge status={badgeStatus} />
          </div>
        ) : null}
      </Stack>
      <div className={qolLayout ? `${styles.kebabFlexItem} ${styles.kebabFlexItemQol}` : styles.kebabFlexItem}>
        <VersionKebabMenu
          version={version}
          isOpen={isKebabOpen}
          onToggle={onKebabToggle}
          onClose={onKebabClose}
          onRestore={onRestore}
          onExport={onExport}
          onOpenInNewWindow={onOpenInNewWindow}
          onPublish={onPublish}
          onViewRunHistory={onViewRunHistory}
          hasRunHistory={hasRunHistory}
          onEdit={onEdit}
          onDuplicate={onDuplicate}
          canEdit={canEdit}
          canCreate={canDuplicateVersion}
          createTooltip={duplicateTooltip}
          editTooltip={editTooltip}
          onRetryDuplicatePermissions={retryDuplicatePermissions}
        />
      </div>
    </li>
  )
}
